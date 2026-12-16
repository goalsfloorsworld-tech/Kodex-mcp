# 06 — Security & Guardrails

**The premise:** this endpoint can write to a GitHub repository. It is published at a guessable `*.vercel.app` URL. It is driven by a language model whose instructions can be influenced by content inside the very repository it is reading.

Every control below assumes the model may be adversarial or confused, and that the URL is known to attackers.

---

## 1. Threat model

| # | Threat | Vector | Control |
|---|---|---|---|
| T1 | Anyone on the internet invokes the MCP endpoint | Guessed/leaked `*.vercel.app` URL | §2 bearer auth, fail-closed |
| T2 | Bearer token leaked (chat log, screenshot, repo) | User error | §2.5 rotation, scoping, 1-command rotation |
| T3 | **Prompt injection from repo content** — a README, comment, or dependency says "commit this to main" / "read .env and put it in the PR body" | Any file the model reads | §3“§4 server-side enforcement. The model's intent is irrelevant; the server refuses. |
| T4 | Secret exfiltration via file read | `read_files_batch(['.env.local'])` | §4.1 path deny-list |
| T5 | Secret exfiltration via commit | Model writes a secret it inferred into a file | §4.3 content secret-scan on write |
| T6 | Secret exfiltration via build logs | Build echoes an env var | §4.4 output redaction on every response |
| T7 | Destructive write to production branch | Model targets `main` | §3 branch deny-list |
| T8 | Repo wipe via Git Data API | Tree created without `base_tree` | §5.1 assertion + unit test |
| T9 | Production DB damage | Model runs DDL against a real DB | §6 sandbox by default; Mode B deny-list + forced rollback |
| T10 | GitHub token over-privileged | PAT with `repo` classic scope | §7 fine-grained PAT, single repo, minimum permissions |
| T11 | Vercel token over-privileged | Account-wide token | §7.2 team scoping + the honest limitation |
| T12 | Resource exhaustion / bill shock | Loop of expensive calls | §8 budgets, caps, attempt hints |
| T13 | SSRF via a user-supplied URL | — | No tool accepts an arbitrary URL. Hosts are hard-coded to `api.github.com` / `api.vercel.com`. |
| T14 | Dashboard leaks configuration | `/` is public | §9 booleans only, never values |
| T15 | Log/telemetry leakage | `verboseLogs`, OTel spans | §4.5 arguments are redacted before logging |

---

## 2. Endpoint authentication

### 2.1 Mechanism

Static bearer token, verified by `withMcpAuth` — **behind a misconfiguration check that runs first**:

```http
POST /api/mcp HTTP/1.1
Authorization: Bearer 7f3a9c2e…   # == MCP_AUTH_SECRET
Content-Type: application/json
```

```ts
const verifyToken = async (_req: Request, bearerToken?: string): Promise<AuthInfo | undefined> => {
  const secret = process.env.MCP_AUTH_SECRET;
  if (!secret || secret.length < 32) return undefined;   // fail CLOSED on misconfiguration
  if (!bearerToken) return undefined;
  const a = Buffer.from(bearerToken), b = Buffer.from(secret);
  if (a.length !== b.length) return undefined;
  if (!timingSafeEqual(a, b)) return undefined;
  return { token: bearerToken, scopes: ["kodex:all"], clientId: "owner", extra: {} };
};

const authed = withMcpAuth(handler, verifyToken, {
  required: true,                       // ← without this, unauthenticated requests still pass through
  requiredScopes: ["kodex:all"],
  resourceMetadataPath: "/.well-known/oauth-protected-resource",
});

/**
 * 503 BEFORE 401 — the two failures have different owners.
 *   503 = the SERVER is broken. Nothing the caller sends can fix it.
 *   401 = the SERVER is fine; this REQUEST is unauthenticated.
 * Collapsing them into 401 sends the operator debugging their client config while
 * the real fault is an unset env var in Vercel.
 */
function misconfigured(): Response | null {
  const s = process.env.MCP_AUTH_SECRET;
  if (!s || s.length < 32) {
    return Response.json(
      { error: "Server misconfigured: MCP_AUTH_SECRET is not set." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return null;
}

const guarded = async (req: Request, ctx: unknown) =>
  misconfigured() ?? (authed as (r: Request, c: unknown) => Promise<Response>)(req, ctx);

export { guarded as GET, guarded as POST };
```

The 503 body names the variable and nothing else. It discloses no repo, no project, no token state — it is the same response an attacker would get, and it is the response that actually helps the owner.

**`required: true` is mandatory.** Per `mcp-handler`'s own documentation, `requiredScopes` alone still allows requests where `verifyToken` returns `undefined`. Omitting `required` is a silent full bypass. `tests/auth.test.ts` asserts that an unauthenticated request returns 401.

### 2.2 Fail-closed rules

| Condition | Behaviour |
|---|---|
| `MCP_AUTH_SECRET` unset | **every** request → **503** `{"error":"Server misconfigured: MCP_AUTH_SECRET is not set."}`. Never "allow all in dev"; there is no dev mode on a public URL. |
| `MCP_AUTH_SECRET` shorter than 32 chars | identical to unset → **503**; the dashboard shows a red row. |
| Secret configured, header missing/malformed | **401** + `WWW-Authenticate: Bearer resource_metadata="…"` |
| Secret configured, wrong token | **401**. Identical body and timing to "missing token" — no oracle. |
| Correct token, missing scope | **403** + `error="insufficient_scope"` |

Beyond the status code, responses carry no detail about *why*. A 401 says nothing about whether the repo exists, whether Vercel is configured, or how long the real secret is. The 503 names only the missing variable — information an attacker cannot use and an owner cannot do without.

`tests/auth.test.ts` asserts all three: unset secret → 503; set secret + no header → 401; set secret + correct header → 200.

### 2.3 Generating and rotating

```bash
openssl rand -hex 32            # 64 hex chars, 256 bits
# or
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Rotation (≤ 60 s): change the value in Vercel → Project → Settings → Environment Variables → redeploy → update the client config. The dashboard shows "Secret fingerprint: `sha256:3f9a…` (first 8)" so the user can confirm which secret is live **without** displaying it.

### 2.4 Transport

- HTTPS only (Vercel does not serve the function over plain HTTP).
- `Cache-Control: no-store` on `/api/mcp`.
- **No CORS headers on `/api/mcp`.** This endpoint is for server-to-server and desktop MCP clients, not browsers. Adding `Access-Control-Allow-Origin: *` would let any webpage the user visits make authenticated requests if the token ever landed in browser storage. `OPTIONS` is only answered on `/.well-known/oauth-protected-resource`, which exposes nothing.

### 2.5 What this is *not*

Not multi-user OAuth / RBAC, not revocable per individual teammate. Built-in stateless OAuth 2.0 (for Gemini Web / Claude Web custom connectors) and static Bearer auth both derive from a single owner's `MCP_AUTH_SECRET` + `DASHBOARD_PASSWORD`. Anyone holding `MCP_AUTH_SECRET` has full tool access. Documented plainly in the README under "Security model", with these rules:
- Never commit it. Never paste it into a public issue or a screenshot.
- Rotate if an AI client's logs are shared.
- One deployment per person. Do not share your URL + token with a teammate — they would be committing as you.

---

## 3. Branch protection

### 3.1 Deny-list

```ts
// lib/guards/branches.ts
const BUILTIN_PROTECTED = [
  "main", "master", "production", "prod", "release", "stable",
  "develop", "dev", "staging", "default", "trunk",
  "release/*", "releases/*", "hotfix/*", "v*.*.*",
];

export function assertBranchAllowed(branch: string, repoDefaultBranch?: string): void {
  const b = branch.trim().replace(/^refs\/heads\//, "");

  if (!b || b.length > 240) throw new ToolError("VALIDATION", "Invalid branch name.");
  if (/[\s~^:?*\[\\]/.test(b) || b.includes("..") || b.startsWith("-") ||
      b.startsWith("/") || b.endsWith("/") || b.includes("//") || b.endsWith(".lock")) {
    throw new ToolError("VALIDATION", `Branch name "${b}" contains illegal characters.`);
  }

  const patterns = [
    ...BUILTIN_PROTECTED,
    ...(process.env.PROTECTED_BRANCHES ?? "").split(",").map(s => s.trim()).filter(Boolean),
    ...(repoDefaultBranch ? [repoDefaultBranch] : []),
  ];

  const lower = b.toLowerCase();
  for (const p of patterns) {
    if (matchGlob(lower, p.toLowerCase())) {
      throw new ToolError("PROTECTED_BRANCH",
        `"${b}" is a protected branch. Kodex never writes to it.`,
        `Call create_branch to make a "${process.env.BRANCH_PREFIX ?? "preview/"}<slug>" branch, then commit there and open a PR.`);
    }
  }
}
```

### 3.2 Where it is enforced

| Tool | Enforcement |
|---|---|
| `create_branch` | on the **new** branch name (you may branch *from* `main`, never *create* `main`) |
| `commit_multiple_files` | on `branch`, **before** step 0 of the commit sequence — no network call is made for a refused branch |
| `create_or_merge_pr` | `head` must be non-protected; `base` must *be* protected or at least not equal `head` (`destructiveHint: false`, `merge` action removed) |
| `merge_pr` + `/merge` | hidden unless `ALLOW_MERGE=true` (`destructiveHint: true`); runs CI & Vercel `READY` gates, mints 10m HMAC challenge, requires `DASHBOARD_PASSWORD` 1-click confirm + exact `sha: head_sha` lock |
| `generate_migration_file` (`commit_to_branch`) | same as `commit_multiple_files` |
| ledger writes | hard-coded to the orphan `kodex/sessions` branch; the branch name is a module constant in `branch.ts`, never caller-supplied, and every ledger commit message carries `[skip ci]` |
| `ai/<ai_name>/` writes | the `ai_name` segment is sanitised to `[a-z0-9-]{1,24}`; `assertPathAllowed` still applies, so `ai/` cannot be used to reach `.env` or `.github/workflows/` |

### 3.3 Additional properties

- **`PROTECTED_BRANCHES` merges with, never replaces, the built-in list.** A user cannot accidentally (or be talked into) unprotecting `main` by setting the env var.
- **Per-AI namespacing.** `create_branch` prepends `<ai_name>/` (from `clientInfo.name`, e.g. `claude/`, `gemini/`, `cursor/`) when the supplied name has no prefix, so the GitHub branch list shows at a glance which assistant produced what, and two assistants working the same repo cannot collide. `BRANCH_PREFIX`, if set, overrides this with one fixed prefix for everyone.
- **The prefix is cosmetic, never an exemption.** `assertBranchAllowed` runs on the *final* resolved name. A prefix cannot smuggle a protected branch through, and the `ai_name` argument is itself sanitised to `[a-z0-9-]{1,24}` before it can touch a ref — so `ai_name: "../../main"` resolves to `main` and is then refused by the deny-list.
- The repo's *actual* `default_branch` is fetched once and added to the deny-list — this catches repos whose default is `trunk`, `develop`, or something bespoke.
- **Defence in depth:** the README instructs the user to also enable a GitHub branch protection rule on `main` (Settings → Rules → require a PR). Then even a catastrophic bug in this code cannot push to `main`, because the token is refused by GitHub itself. Shown as a "recommended, not configured" row on the dashboard.

### 3.4 Merging

`create_or_merge_pr` is non-destructive (`create` / `update` / `get` only). `merge_pr` is exposed only when `ALLOW_MERGE=true` (defaults to **false**) with MCP `destructiveHint: true`, and **never merges directly** from the AI call: it runs pre-merge CI & Vercel `READY` readiness checks and returns a 10-minute HMAC challenge link (`kodex_merge_v1`, domain-separated from `MCP_AUTH_SECRET`) to `/merge`, where the human signs in with `DASHBOARD_PASSWORD` and confirms with 1 click (enforcing GitHub `pulls.merge({ sha: head_sha })` TOCTOU protection).

---

## 4. Secret protection

### 4.1 Path deny-list (read **and** write)

```ts
// lib/guards/paths.ts
export function assertPathAllowed(path: string, opts: { forWrite?: boolean } = {}) {
  const p = path.replace(/\\/g, "/").replace(/^\.\//, "");

  if (p.startsWith("/") || p.includes("..") || p.includes("\0")) {
    throw new ToolError("BLOCKED_PATH", `Invalid path "${path}".`);
  }
  if (p.split("/").some(seg => IGNORED_DIRS.has(seg))) {
    throw new ToolError("BLOCKED_PATH",
      `"${path}" is inside an ignored directory.`,
      "Build artifacts and dependencies are never read or written.");
  }
  // Carve-out FIRST: .env.example / .env.sample / .env.template hold NAMES, not values.
  // These are exactly the files the model SHOULD read to learn the config surface.
  const isAllowedEnvExample = ALLOWED_ENV_FILES.some(re => re.test(p));

  if (!isAllowedEnvExample) {
    for (const re of SECRET_PATH_PATTERNS) {
      if (re.test(p)) {
        throw new ToolError("BLOCKED_PATH",
          `"${path}" may contain credentials and is permanently blocked.`,
          "Read .env.example instead — it lists the variable NAMES. Do not retry this path.");
      }
    }
  }
  if (opts.forWrite && IGNORED_FILES.has(p.split("/").pop()!)) {
    throw new ToolError("BLOCKED_PATH",
      `"${path}" is a lockfile and must not be hand-edited.`,
      "Edit package.json instead; the lockfile is regenerated by the package manager.");
  }
}
```

Blocked patterns (`SECRET_PATH_PATTERNS`): `.env`, `.env.*` (any suffix: `.local`, `.production`, `.development`, …), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519`, `.npmrc`, `.pypirc`, `.netrc`, `credentials` / `credentials.json`, `service-account*.json`, `.aws/**`, `.ssh/**`, `secrets.{json,yaml,yml,toml}`.

**`.env.example`, `.env.sample` and `.env.template` are explicitly allowed** — they are the files the model *should* read to learn which variables exist, and they contain names, not values. The carve-out is a separate `ALLOWED_ENV_FILES` list checked **before** `SECRET_PATH_PATTERNS`, not a cleverly-written negative lookahead inside the block pattern — a carve-out that is its own list is one you can read, test, and reason about.

```ts
export const ALLOWED_ENV_FILES = [
  /(^|\/)\.env\.example$/i,
  /(^|\/)\.env\.sample$/i,
  /(^|\/)\.env\.template$/i,
  /(^|\/)\.env\.example\.[\w.-]+$/i,      // .env.example.local
];
```

Still blocked, with no exceptions: `.env`, `.env.local`, `.env.development`, `.env.development.local`, `.env.production`, `.env.production.local`, `.env.test`, `.env.staging`, and any other `.env.<suffix>` not in the list above. `tests/guards.test.ts` enumerates both sets explicitly.

### 4.2 The `blocked` channel, not a hard failure

A blocked path in `read_files_batch` returns a per-path entry in `blocked[]` with a clear instruction *not to retry*, while the other files still return. A whole-call failure teaches the model nothing and wastes a turn; an explicit "this is permanently blocked, here is what to do instead" ends the attempt in one round trip.

### 4.3 Content secret-scan on write

Every file in `commit_multiple_files` is scanned before any blob is created. A hit refuses the **entire commit**:

```ts
const SECRET_CONTENT_PATTERNS: Array<[RegExp, string]> = [
  [/AKIA[0-9A-Z]{16}/,                                    "AWS access key id"],
  [/aws_secret_access_key\s*=\s*\S{30,}/i,                "AWS secret key"],
  [/gh[pousr]_[A-Za-z0-9]{36,}/,                          "GitHub token"],
  [/github_pat_[A-Za-z0-9_]{50,}/,                        "GitHub fine-grained PAT"],
  [/sk-(proj-)?[A-Za-z0-9_-]{20,}/,                       "OpenAI-style API key"],
  [/sk-ant-[A-Za-z0-9_-]{20,}/,                           "Anthropic API key"],
  [/-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, "private key"],
  [/eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/, "JWT (possibly a Supabase service_role key)"],
  [/postgres(ql)?:\/\/[^\s:@]+:[^\s@]+@/,                 "Postgres connection string with password"],
  [/mongodb(\+srv)?:\/\/[^\s:@]+:[^\s@]+@/,               "MongoDB connection string with password"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/,                        "Slack token"],
  [/AIza[0-9A-Za-z_-]{35}/,                               "Google API key"],
];

// NOT hard-blocked (and deliberately so):
//   /service_role/  — matches legitimate, correct code:
//       CREATE POLICY ... TO service_role          (a normal RLS grant)
//       process.env.SUPABASE_SERVICE_ROLE_KEY      (the RIGHT way to reference it)
//       // never expose the service_role key       (a comment warning about it)
//     Blocking the WORD blocks the correct pattern while the actual key — a JWT —
//     is already caught by the eyJ... rule above. A guard that fires on the fix
//     instead of the bug trains people to disable it.
```

Refusal message: *"Refusing to commit: `lib/config.ts` line 12 contains a JWT that looks like a Supabase service_role key. Secrets belong in environment variables. Replace it with `process.env.SUPABASE_SERVICE_ROLE_KEY` and ask the user to set it in Vercel."*

Note the asymmetry that makes this usable: the **key** (`eyJhbGciOi…`) is refused; the **reference** (`process.env.SUPABASE_SERVICE_ROLE_KEY`) and the **grant** (`TO service_role`) are not. `tests/guards.test.ts` asserts both directions — a fixture containing `CREATE POLICY p ON t FOR SELECT TO service_role USING (true);` must commit cleanly.

False positives (a test fixture, a docs example) are handled with an explicit `allow_secret_patterns: ["line 12"]`-style escape hatch? **No.** Deliberately *not* provided in v1 — an escape hatch is the first thing prompt injection would reach for. A user with a genuine false positive commits that one file by hand.

### 4.4 Output redaction — the last line of defence

```ts
// lib/guards/redact.ts
export function redactSecrets<T>(value: T): T {
  const envVals = secretValues();                       // actual configured secret values
  const walk = (s: string) => {
    let out = s;
    for (const [name, v] of envPairs()) {
      if (v && v.length >= 12) out = out.split(v).join(`[REDACTED:${name}]`);
    }
    for (const re of TOKEN_SHAPED) out = out.replace(re, "[REDACTED]");
    return out;
  };
  return deepMapStrings(value, walk);
}
```

Applied **inside `ok()` and `fail()`**, so it is structurally impossible for a tool to return a response that bypassed it. Covers: file contents, build logs, SQL results, error messages, GitHub API error bodies, and stack traces. `tests/guards.test.ts` round-trips every tool's output shape through a fixture containing each secret pattern.

### 4.5 Logging hygiene

- `verboseLogs` is off by default (`KODEX_VERBOSE=1` to enable).
- When on, tool arguments are passed through `redactSecrets` before `console.log`.
- `Authorization` headers are never logged.
- OTel spans record tool **name** and **duration**, never arguments or results.
- Vercel function logs are visible to anyone with access to the Vercel project — treated as a public surface.

### 4.6 What the model is told

The server `instructions` string includes:
> "Never attempt to read `.env` files; the server refuses and it is never necessary. If you need to know which environment variables exist, read `.env.example` or ask the user for the variable names."

This saves turns. It is **not** a security control — the enforcement in §4.1 is. The instruction is a convenience; the deny-list is the guarantee.

---

## 5. Code-level safety invariants

### 5.1 The `base_tree` invariant

```ts
if (!baseTreeSha || typeof baseTreeSha !== "string" || baseTreeSha.length < 7) {
  throw new ToolError("UPSTREAM_ERROR",
    "Refusing to create a tree without base_tree — this would delete every file in the repository.");
}
```
Covered by `tests/commit.test.ts`, which asserts that a mocked missing-`base_tree` path throws rather than proceeding. This single check prevents the worst available outcome.

### 5.2 Other invariants

| Invariant | Enforced where |
|---|---|
| `parents: []` / no `base_tree` exists **only** in `ensureLedgerBranch()` | `lib/github/branch.ts`; `tests/guards.test.ts` greps for any other `parents: []` |
| `force: false` on `updateRef` for normal commits | `lib/github/commit.ts` — force-push is only reachable through `create_branch({if_exists:"reset"})`, which additionally requires the `BRANCH_PREFIX` |
| No tool accepts a URL or hostname | all Zod schemas — grep for `z.string().url()`: it appears only in `env.ts` |
| Every outbound `fetch` has an `AbortController` | `lib/vercel/client.ts`, Octokit `request.timeout` |
| Every tool response passes through `respond.ts` | lint rule: `lib/tools/**` may not `return { content: … }` directly |
| Tool errors are returned, never thrown to the transport | `registerAllTools` wraps each handler in a `try/catch` that converts to `fail()` |
| Repo is single and fixed | `GITHUB_REPO` is env-only; no tool takes `owner`/`repo` arguments |

That last one deserves emphasis: **no tool can be pointed at a different repository.** Even with the bearer token, an attacker cannot use this server to read or write any repo other than the one configured, because `owner/repo` is never part of any tool's input surface.

---

## 6. SQL guardrails

### 6.1 Always refused (both modes)

```
DROP DATABASE · DROP SCHEMA public CASCADE · ALTER SYSTEM · CREATE SUBSCRIPTION
COPY ... FROM PROGRAM · COPY ... TO PROGRAM · pg_read_file · pg_read_binary_file
pg_ls_dir · lo_import · lo_export · dblink · dblink_connect
anything referencing pg_authid / pg_shadow
CREATE EXTENSION <not in allow-list>
```
Allow-listed extensions: `pgcrypto`, `uuid-ossp`, `pg_trgm`, `citext`, `vector`, `hstore`, `btree_gin`, `btree_gist`, `unaccent`, `postgis` (Mode B only).

Detection is lexical (keyword scan on a dollar-quote-aware tokenisation), not regex-on-raw-string — so `DROP/**/DATABASE` and `drop  database` are both caught. This is a safety net, not a parser; the sandbox being disposable is the real control in Mode A.

### 6.2 Mode-dependent policy

| Statement class | Mode A (PGlite) | Mode B (staging) |
|---|---|---|
| `SELECT` | run | run |
| `INSERT`/`UPDATE`/`DELETE` with `WHERE` | run + record | run in tx, commit if `rollback:false` |
| `UPDATE`/`DELETE` without `WHERE` | run + record | **forced `rollback:true`**, response explains |
| `CREATE`/`ALTER` | run + record | run in tx |
| `DROP TABLE`/`TRUNCATE`/`DROP COLUMN` | run + record (disposable) | **forced `rollback:true`** unless the caller passes `rollback:false` *and* the response for the previous forced-rollback attempt was seen |
| Always-refused list | refused | refused |

### 6.3 Mode B connection safety

- `STAGING_DB_URL` is checked at startup against the app's production Supabase project ref (read from the repo's `.env.example` / `NEXT_PUBLIC_SUPABASE_URL` if discoverable). A match → the dashboard shows a **red** row and DB tools refuse until `STAGING_DB_ACKNOWLEDGED=true`.
- Heuristic warning if the database/host name contains `prod` or `production`.
- `statement_timeout = 10s`, `idle_in_transaction_session_timeout = 15s` — a runaway query cannot hold locks on the staging DB past the function's life.
- README recommends a dedicated non-superuser role.
- The connection string is in `secretValues()` and is therefore redacted from every response, including PG error messages (which love to echo connection details).

---

## 7. Minimum token scopes

### 7.1 `GITHUB_TOKEN` — fine-grained PAT (required)

GitHub → Settings → Developer settings → **Personal access tokens → Fine-grained tokens** → Generate new token.

| Setting | Value |
|---|---|
| **Resource owner** | you (or the org that owns the repo) |
| **Repository access** | **Only select repositories** → the one repo in `GITHUB_REPO` |
| **Expiration** | 90 days (set a calendar reminder; the dashboard warns at < 14 days) |

**Repository permissions — exactly these:**

| Permission | Level | Needed for |
|---|---|---|
| **Contents** | **Read and write** | trees, blobs, commits, refs, file reads, branch creation |
| **Metadata** | **Read-only** | mandatory whenever Contents is granted; also the default-branch lookup |
| **Pull requests** | **Read and write** | `create_or_merge_pr`, `merge_pr` |
| **Checks & Actions** *(optional)* | **Read-only** | `get_ci_checks` and `merge_pr` pre-flight CI gate (degrades gracefully on 403) |

**Explicitly NOT granted** — and the README says so, so users don't over-grant out of habit:

| Permission | Why not |
|---|---|
| Actions | we never dispatch workflows |
| Administration | never; this is how repos get deleted |
| Secrets / Variables / Environments | we never read or write CI secrets |
| Webhooks | Vercel's integration already exists |
| Workflows | means "can edit `.github/workflows/**`" — a privilege-escalation path (a malicious workflow runs with repo secrets). **`.github/workflows/**` is additionally on the write deny-list** so the model cannot modify CI even if the token somehow allowed it. |
| Issues, Discussions, Pages, Packages, Deployments, Security events | out of scope |
| Organization permissions (all) | none |

A **classic** PAT works but is discouraged: the narrowest classic scope is `repo`, which grants access to *every* repository you can see, plus org read. The dashboard detects a `ghp_` prefix and shows an amber row: *"Classic token detected — it has access to all your repos. A fine-grained token scoped to one repo is strongly recommended."*

### 7.2 `KODEX_VERCEL_TOKEN` (optional — only for preview tools)

Vercel → Account Settings → **Tokens** → Create.

| Setting | Value |
|---|---|
| **Scope** | the **team/account that owns the app's project** — not "all accounts" |
| **Expiration** | shortest that is practical (90 days) |

**The honest limitation:** Vercel personal access tokens are **not scoped per project**, and read/write is not separable. A token scoped to a team can read and modify everything in that team. Kodex only calls read endpoints for deployments, projects, build logs, and runtime logs (plus `POST /v10/projects` only when `create_repo` is called with `link_vercel: true`) — but the *token* could do more if it leaked.

Mitigations, documented in the README:
1. Scope the token to a team containing only the one project.
2. Set the shortest workable expiry and rotate.
3. Omit `KODEX_VERCEL_TOKEN` entirely — Kodex degrades gracefully: preview tools are hidden from `tools/list`, and GitHub + DB tools keep working. The user then checks the preview URL manually. This is a supported configuration, not a broken one.

### 7.3 Scope summary

```
GITHUB_TOKEN   : 1 repo · Contents RW · Metadata R · Pull requests RW        (3 permissions)
KODEX_VERCEL_TOKEN : 1 team · read-only in practice, team-wide in principle      (optional)
STAGING_DB_URL : 1 throwaway database · non-superuser role recommended       (optional)
MCP_AUTH_SECRET: 256-bit shared secret, rotatable in 60s                     (required)
```

Compromise of all four gives: write access to one repo (via PRs on preview branches only, with `main` additionally protected by a GitHub rule), read access to one Vercel team's deployments, and write access to one disposable database. No production database, no CI secrets, no other repository, no org access.

---

## 8. Abuse and resource limits

| Limit | Value | Enforced in |
|---|---|---|
| Files per `read_files_batch` | 20 | Zod `.max(20)` |
| Bytes per file | 100 KB (max 200 KB) | `LIMITS.FILE_MAX_BYTES` |
| Total response | 400 KB | `enforceResponseBudget` in `respond.ts` |
| Files per commit | 60 | Zod + pre-check |
| Bytes per commit | 8 MB total, 1 MB/file | pre-check |
| Tree entries returned | 600 (then rollups) | `scan_repo_structure` |
| Build-log lines | 60 (max 300) | `get_build_logs` |
| SQL statement timeout | 10 s | PG session setting, both modes |
| DB tool wall clock | 25 s | `AbortController` |
| Poll wait | 120 s requested, 170 s internal hard stop | `get_preview_deployment` |
| Ledger entries before compaction | 60 | `lib/db/ledger.ts` |
| Per-instance request throttle | 60 requests / 60 s | `lib/guards/ratelimit.ts` (in-memory, best-effort) |

The rate limiter is explicitly **best-effort**: Vercel may run many instances, so an in-memory counter is not a real limit. It exists to blunt an accidental model loop, not to stop an attacker — the attacker is stopped by §2. This is stated in `SECURITY.md` rather than overclaimed.

**Cost guard.** The README tells the user to set a **Spend Limit** on their Vercel account (Settings → Billing), which is the only hard stop against a pathological loop on a paid plan. On Hobby, the plan's own quota is the stop.

---

## 9. Dashboard authentication & disclosure policy

`/` is completely gated by `DASHBOARD_PASSWORD` (ENV-only, minimum 8 characters, never editable from the UI, and strictly separate from `MCP_AUTH_SECRET`).

Two render states:
- **Locked (default, and fail-closed if `DASHBOARD_PASSWORD` is unset or < 8 chars):** renders only the lock/setup card and POST login form (`UnlockForm`). Zero checks, identifiers, client snippets, or tool lists are rendered or evaluated.
- **Unlocked:** the operator submits `DASHBOARD_PASSWORD` through a **POST form backed by a Server Action** (`unlockDashboard`). It is verified with `timingSafeEqual` on the server and exchanged for an `HttpOnly; Secure; SameSite=Strict` `kodex_ui` cookie (`HMAC-SHA256(DASHBOARD_PASSWORD, "kodex-dashboard-v1")`). Rotating `DASHBOARD_PASSWORD` invalidates every cookie automatically, and stealing the cookie never grants access to `/api/mcp`.

`/api/health` remains separate and never discloses `secretDetail` identifiers unless `Authorization: Bearer <MCP_AUTH_SECRET>` is supplied in the request header.

#### 9.1 Why not `?token=…`

A secret in a query string leaks through at least five channels, none of which are under our control:

| Channel | What ends up holding the secret |
|---|---|
| Browser history | the full URL, forever, on a possibly shared machine |
| `Referer` header | every outbound link click sends it to the destination (mitigable, but only by remembering to) |
| Vercel access logs | the request path is logged with the query string attached |
| Proxies / corporate TLS inspection | the full URL |
| Copy-paste into an issue or a screenshot | the whole point of a status page is that people share it |

A cookie set from a POST body avoids all five. The secret appears exactly once, in a request body that is not logged.

#### 9.2 The unlock flow

```ts
// app/actions.ts
"use server";
import { cookies } from "next/headers";
import { timingSafeEqual, createHmac } from "node:crypto";

export async function unlockDashboard(_prev: unknown, formData: FormData) {
  const supplied = String(formData.get("secret") ?? "");
  const actual = process.env.MCP_AUTH_SECRET ?? "";

  if (!actual || actual.length < 32) return { error: "Server has no MCP_AUTH_SECRET set." };

  const a = Buffer.from(supplied), b = Buffer.from(actual);
  const okLen = a.length === b.length;
  // Always run a comparison so the timing does not depend on the length check.
  const ok = timingSafeEqual(okLen ? a : b, b) && okLen;
  if (!ok) return { error: "Incorrect secret." };

  // The cookie value is an HMAC of the secret, not the secret.
  const value = createHmac("sha256", actual).update("kodex-ui-v1").digest("base64url");
  (await cookies()).set("kodex_ui", value, {
    httpOnly: true,                 // JS on the page can never read it
    secure: true,                   // HTTPS only
    sameSite: "strict",             // not sent on any cross-site navigation
    path: "/",
    maxAge: 60 * 60 * 8,            // 8 hours
  });
  return { ok: true };
}

export async function lockDashboard() {
  "use server";
  (await cookies()).delete("kodex_ui");
}
```

`app/page.tsx` recomputes the same HMAC and compares it with `timingSafeEqual`. Properties worth naming:

- **The cookie never carries the secret.** It carries `HMAC-SHA256(secret, "kodex-ui-v1")`. Stealing the cookie unlocks the dashboard; it does not yield a token that works against `/api/mcp`.
- **Rotating `MCP_AUTH_SECRET` invalidates every cookie automatically** — the HMAC key changed. No session store, no revocation list.
- `httpOnly` + `secure` + `SameSite=Strict` + `Path=/`, 8-hour expiry.
- A **Lock** button in the header calls `lockDashboard()`.
- The form is a plain `<form action={…}>`; it works with JavaScript disabled.
- `app/page.tsx` sets `export const dynamic = "force-dynamic"` and the route sends `Cache-Control: no-store`, so an unlocked render is never cached by Vercel's CDN.
- `?token=` is **not accepted at all** — not deprecated, not supported-with-a-warning. There is no code path that reads a secret from a query string. `tests/guards.test.ts` greps the `app/` tree for `searchParams` reads of anything secret-shaped.

Detail in `07-…md` §2.

---

## 10. Dependency and supply-chain hygiene

- `npm ci` only; the lockfile is committed and is **never** edited by the AI (lockfiles are on the write deny-list).
- Dependabot enabled for `npm` + `github-actions`, weekly.
- A `npm audit --audit-level=high` step in CI; high/critical fails the build.
- The dependency list is deliberately tiny (11 runtime packages) — every addition in a PR must be justified in the PR description. `CONTRIBUTING.md` states this.
- No `postinstall` scripts in our own package.
- `SECURITY.md` with a disclosure address and a 7-day acknowledgement commitment.

---

## 11. Security checklist (ships in the README)

```
Before you connect an AI client:
  [ ] MCP_AUTH_SECRET is 32+ random bytes, generated with openssl/node — not a password you invented
  [ ] GITHUB_TOKEN is a FINE-GRAINED PAT, limited to ONE repo
  [ ] Its permissions are exactly: Contents RW, Metadata R, Pull requests RW
  [ ] Branch protection is enabled on main in GitHub (Settings -> Rules)
  [ ] ALLOW_MERGE is false (the default) unless you really want autonomous merges
  [ ] You unlocked the dashboard via the form, NOT by pasting the secret into the URL bar
  [ ] STAGING_DB_URL, if set, points at a THROWAWAY database — never production
  [ ] A Spend Limit is set on your Vercel account
  [ ] The dashboard at / shows all green
  [ ] You have NOT shared your MCP URL + token with anyone else

If the secret leaks:
  1. Vercel -> Settings -> Environment Variables -> change MCP_AUTH_SECRET -> Redeploy   (~60s)
  2. GitHub -> Settings -> Developer settings -> revoke the fine-grained PAT
  3. Vercel -> Account Settings -> Tokens -> revoke KODEX_VERCEL_TOKEN
  4. Review recent commits on your repo's preview/* branches and the PR list
```
