<h1 align="center">Kodex MCP</h1>

<p align="center">
  <b>Your AI chat can finally ship code.</b><br>
  No Pro subscription. No laptop. No copy-paste.
</p>

<p align="center">
  <img alt="Kodex MCP connected to Gemini, Claude, ChatGPT, DeepSeek, Cursor, VS Code and Antigravity" src="assets/social-preview.png" width="100%">
</p>

<p align="center">
  Works with <b>Gemini · Claude · ChatGPT · DeepSeek · Cursor · VS Code · Antigravity</b><br>
  and any other MCP-capable IDE or CLI.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Up to 19 tools" src="https://img.shields.io/badge/tools-up%20to%2019-brightgreen.svg">
  <img alt="<4.5k tokens" src="https://img.shields.io/badge/schema-%3C4.5k%20tokens-brightgreen.svg">
  <img alt="Vercel Hobby" src="https://img.shields.io/badge/runs%20on-Vercel%20Hobby%20(free)-black.svg">
  <a href="https://glama.ai/mcp/servers/md-neyab/Kodex-mcp"><img alt="Kodex MCP on Glama" src="https://glama.ai/mcp/servers/md-neyab/Kodex-mcp/badges/score.svg"></a>
</p>

---

## Why

Claude can already work on a real project end to end, but that power sits behind a Pro subscription. Many students in India now have Gemini Pro through Jio, yet they still cannot point it at their GitHub project and ask it to ship a change. Kodex MCP closes that gap.

Deploy Kodex on your own Vercel account, connect it once to your AI, and that AI can read your repositories, create a branch, test SQL in a safe sandbox, commit, open a pull request, check the Vercel preview and fix a failed build from its logs.

**You stay in full control.** Your GitHub token lives in your own deployment, protected branches refuse direct commits, secret files are blocked, and merging waits for your approval.

Using an AI assistant to change a real app today also means five context switches per iteration:

| Pain | Today |
|---|---|
| Read a repo | The official GitHub MCP exposes 80–100+ tools; the tool list alone costs 15–40k tokens before a single file is read. One file per call. |
| Commit changes | The AI writes a diff into chat; you copy it, save it, `git add/commit/push` by hand. |
| See the result | You open Vercel, wait, copy the preview URL back into chat. |
| Fix a failed build | You copy build logs out of the Vercel dashboard and paste them back into chat. |
| Change the DB | The AI guesses SQL; you run it against **production** Supabase and find out it was wrong. |

The riskiest step — the database migration — has no safety net at all.

**Kodex collapses that into one multi-repo endpoint and up to 19 tools (<4.5k tokens of schema).** The AI discovers or creates repos, drives the whole loop, verifies previews/CI/runtime logs, and hands you a live preview URL, a 1-click `/merge` approval link (when enabled), and a single `migration.sql` at the end.

## What you get

- **One commit, not ten — with surgical patches.** `commit_multiple_files` writes every changed file in a single atomic Git commit via the Git Data API (`upsert`, `patch` search/replace hunks, or `delete`) — so large files aren't truncated and Vercel builds once, not N times.
- **A preview URL before anything touches `main`.** The AI pushes to its own branch, watches the Vercel build, probes live routes (`inspect_preview_url`), checks GitHub Actions (`get_ci_checks`), and hands you a verified URL.
- **Self-healing builds & runtime logs.** On build failure it pulls the *actionable* part of the build log (`{file, line, message}`); on 500s it streams recent serverless/edge errors (`get_runtime_logs`). It also knows which failures it must **not** retry (a missing env var is yours to fix, not its).
- **Safe 1-click merge gate.** `create_or_merge_pr` is strictly non-destructive (`create`/`update`/`get`). Even when `ALLOW_MERGE=true` exposes `merge_pr` (`destructiveHint: true`), the server runs CI + Vercel readiness gates and issues a 10-minute HMAC challenge link to `/merge` behind `DASHBOARD_PASSWORD` — preventing silent AI merges even if "Always Allow" is enabled in your client.
- **SQL proven before production.** DDL runs against an embedded Postgres (PGlite) seeded from your own schema, then compiles into one clean, idempotent `migration.sql` that you run yourself.
- **Guard rails that are structural, not advisory.** Protected branches, `.env` blocking and output redaction are enforced in the server, so prompt injection inside a repo file cannot talk the model out of them.
- **Multi-AI by design.** Claude, Gemini and Cursor each get their own branch namespace and workspace, and can hand work to each other.

## How it works

```
┌───────────────────────────────────────────────────────────────────────────┐
│  AI CLIENT  (Claude / Cursor / Gemini CLI / VS Code / any MCP client)     │
└───────────────────────────────┬───────────────────────────────────────────┘
                                │ HTTPS · Streamable HTTP · Bearer token
                                ↓
╔═══════════════════════════════════════════════════════════════════════════╗
║  YOUR VERCEL DEPLOYMENT                                                   ║
║  /                 Locked status dashboard (DASHBOARD_PASSWORD)          ║
║  /merge            1-click PR merge gate (DASHBOARD_PASSWORD + HMAC)      ║
║  /api/mcp          Dynamic tools/list (up to 19) · guards · redaction     ║
║         ┌──────────────┬──────────────┬──────────────┐                    ║
║         ↓              ↓              ↓              ↓                    ║
║   lib/github     lib/vercel       lib/db        lib/guards                ║
╚═════════│══════════════│══════════════│══════════════════════════════════╝
          ↓              ↓              ├── PGlite (WASM Postgres, per-repo)
   GitHub REST +   Vercel REST API      └── STAGING_DB_URL (optional)
   Git Data API    (auto-matched)
          │              │
          ↓              │ Vercel's Git integration builds every push
   YOUR APP REPOS ───────┘
```

The loop, in a few tool calls:

```
list_repos → scan_repo_structure → read_files_batch → create_branch → commit_multiple_files (upsert/patch)
   → get_preview_deployment ──┬── READY → inspect_preview_url / get_ci_checks → (on 500) get_runtime_logs
                              │           └→ create_or_merge_pr → (opt-in) merge_pr → human clicks /merge
                              └── ERROR → get_build_logs → fix → commit again
```

> **Full step-by-step guide:** See [`SETUP.md`](SETUP.md) for detailed instructions on what is required vs. optional, GitHub PAT choices, Vercel auto-matching, and multi-repo workflows.

## Quick start (5 minutes)

### 1. Deploy

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fmd-neyab%2FKodex-mcp&project-name=kodex-mcp&repository-name=kodex-mcp&env=DASHBOARD_PASSWORD,MCP_AUTH_SECRET,GITHUB_TOKEN&envDescription=Set%20separate%20DASHBOARD_PASSWORD%20and%20MCP_AUTH_SECRET%20plus%20your%20GITHUB_TOKEN%20(add%20optional%20KODEX_VERCEL_TOKEN%20for%20Vercel%20previews))

Or fork [`md-neyab/Kodex-mcp`](https://github.com/md-neyab/Kodex-mcp) and import it directly on Vercel.

### 2. Set the two separate passwords

- **`DASHBOARD_PASSWORD`** (≥ 8 chars) — unlocks the web console at `/` via an `HttpOnly`, `SameSite=Strict` cookie.
- **`MCP_AUTH_SECRET`** (`openssl rand -hex 32`) — authenticates AI clients on `/api/mcp`.

Both are managed strictly via Vercel Environment Variables and are never editable from the UI.

```bash
openssl rand -hex 32          # → MCP_AUTH_SECRET
```

### 3. Create a GitHub PAT

GitHub → Settings → Developer settings → **Personal access tokens** → Generate new token.

| Setting | Value |
|---|---|
| Repository access | Selected repositories (multi-repo) or all repositories (classic/broad PAT for `create_repo`) |
| Contents | **Read and write** |
| Metadata | **Read-only** |
| Pull requests | **Read and write** |
| Actions & Commit statuses *(optional)* | **Read-only** (for `get_ci_checks` workflow runs & failed job logs; degrades gracefully if omitted) |
| Everything else | **No access** — especially Workflows write and Secrets |

### 4. (Optional, independent) Create a Vercel token

Vercel → Account Settings → **Tokens**, scoped to the team that owns your app projects. Kodex automatically matches each GitHub `owner/repo` to its linked Vercel project — set `KODEX_VERCEL_TOKEN` (prefixed with `KODEX_` so it never collides with Vercel's reserved system env vars) and `KODEX_VERCEL_TEAM_ID` if projects live under a team.

Leave `KODEX_VERCEL_TOKEN` blank and Kodex automatically hides the Vercel tools from `tools/list` — GitHub and database tools keep working cleanly without wasting context tokens.

### 5. Open your dashboard

`https://<your-app>.vercel.app` is locked behind `DASHBOARD_PASSWORD`. Once unlocked, it runs live checks, displays only the currently exposed tools, and gives copy-paste snippets for your AI client.

### 6. Connect your client

```bash
claude mcp add --transport http kodex \
  https://<your-app>.vercel.app/api/mcp \
  --header "Authorization: Bearer $MCP_AUTH_SECRET"
```

The dashboard has copy-paste snippets for Claude Code, Claude Desktop, Cursor, Gemini CLI and VS Code. Verify with:

```bash
curl -s -X POST https://<your-app>.vercel.app/api/mcp \
  -H "Authorization: Bearer $MCP_AUTH_SECRET" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 400
```

### 7. Try it

> "Scan my repo and add a dark-mode toggle on a preview branch."

## The 19 tools (18 by default; `merge_pr` requires `ALLOW_MERGE=true`)

| Tool | What it does |
|---|---|
| `list_repos` | List pushable GitHub repos, auto-matched with linked Vercel projects |
| `create_repo` | Create a new GitHub repo (with initial commit) and optionally link Vercel |
| `scan_repo_structure` | Whole repo map in one call; prunes `node_modules`, build output, lockfiles |
| `read_files_batch` | Up to 20 files per call, middle-truncated, line-numbered |
| `search_code` | GitHub code search with a local-scan fallback for non-default branches |
| `create_branch` | Safe working branch, auto-namespaced `<ai_name>/<slug>` |
| `commit_multiple_files` | N files → **one atomic commit** (`upsert` / surgical `patch` / `delete`) |
| `create_or_merge_pr` | Open, update, or inspect a PR (non-destructive; `destructiveHint: false`) |
| `merge_pr` | Opt-in (`ALLOW_MERGE=true`, `destructiveHint: true`): runs CI + preview gates & mints a 10m `/merge` approval link |
| `read_ai_handoffs` | Single-call digest of `ai/*/handoff.md` and `ai/*/db/` across assistants |
| `get_ci_checks` | GitHub check runs, annotations & single-job error logs for a branch/SHA |
| `get_preview_deployment` | Find and watch the Vercel build for a commit SHA; auto-matches project by `repo` |
| `get_build_logs` | Ranked error extraction + a classification of whether it is fixable in code |
| `inspect_preview_url` | SSRF-locked route health, latency, redirect & Next.js error-boundary checks |
| `get_runtime_logs` | Bounded live NDJSON stream of recent Vercel runtime errors (Hobby retains ~1h) |
| `inspect_db_schema` | Compact schema digest from a per-repo isolated sandbox seeded with your schema |
| `test_sql_query` | Run SQL safely; SQLSTATE errors come back with an actionable hint |
| `generate_migration_file` | Ledger → ordered, coalesced, idempotent, **verified** `migration.sql` |
| `get_setup_status` | The server's configuration, your AI identity, and the limits |

`tests/schema-budget.test.ts` fails the build if the combined 19-tool schema exceeds **4,500 tokens**. The budget is the product.

## Working with more than one AI

Branches are namespaced per assistant: `claude/add-billing`, `gemini/fix-auth`. The name comes from `clientInfo.name` on the MCP handshake, so two assistants never collide.

Each assistant keeps exactly two things, and nothing else:

```
ai/
├── claude/
│   ├── handoff.md                                  ← ONE rolling file, rewritten in place
│   └── db/20261211T143000_add_orders_currency.sql
└── gemini/
    ├── handoff.md
    └── db/20261210T090000_add_auth_triggers.sql
```

`handoff.md` is capped at ~150 lines with fixed sections (Objective · Decisions · Files changed · Preview · Next steps · Open questions), written so a *different* AI with no memory of the session can continue. To hand work over, tell the next assistant:

> "Read `ai/claude/handoff.md` and continue."

The server warns if an assistant starts a second note file, and `scan_repo_structure` always surfaces `ai/*/handoff.md` under `notable_files`.

## Database sandbox

| | **Mode A — Embedded** (default) | **Mode B — Staging** |
|---|---|---|
| Config | none | `STAGING_DB_URL` |
| Engine | PGlite (Postgres compiled to WASM), in-memory | a real throwaway Postgres |
| Data | schema only, empty tables | real-ish test data |
| Preview URL | app builds and renders, DB calls return empty | **fully functional** |

Both modes record your DDL in a session ledger and compile it the same way. The ledger lives on an orphan `kodex/sessions` branch, and every ledger commit carries `[skip ci]` so it never triggers a build.

The compiler **coalesces** (two `ADD COLUMN`s on one table become one `ALTER TABLE`), **reorders** into dependency-safe phases, **rewrites for idempotency** (including the cases Postgres has no `IF NOT EXISTS` for — enums, policies, constraints), and then **verifies** by applying the result twice to a fresh sandbox. `verified: true` is earned, not claimed.

### Known limitations, stated up front

- **Prisma-only repos.** If you have `prisma/schema.prisma` but no SQL migrations, the schema is translated **approximately** (composite keys, native type attributes and `Unsupported()` are not covered). Prisma writes SQL migrations by default, so most repos are unaffected.
- **Extensions.** `pgvector`, `pg_cron`, `postgis`, `pgsodium` and friends are not in PGlite's contrib bundle. They are skipped while loading the baseline, with a warning — your own statements are never rewritten, because real Supabase does have them.
- **Supabase objects are shimmed.** `auth.users`, `auth.uid()` and `storage.*` exist in the sandbox so your migrations apply, but they are **never** written into the generated migration.

## Security model

### What it protects against

| Threat | Control |
|---|---|
| Anyone POSTing to your public URL | Static Bearer token or built-in stateless OAuth 2.0 (RFC 8414 / 9728 / 7591 for Gemini Web / Claude Web), fail-closed. No secret → **503**; wrong/invalid token → **401**. There is no dev-mode bypass. |
| Prompt injection from repo content | Branch, path and SQL guards run in the **server**, on a chokepoint every tool returns through. The model's intent is irrelevant. |
| Secret exfiltration via file read | `.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.json` and friends are permanently blocked. `.env.example` is explicitly allowed — it holds names, not values. |
| Secret exfiltration via commit | Content is scanned for real key formats before any blob is uploaded; a hit refuses the whole commit. |
| Secret exfiltration via build logs | Every response passes through deep redaction of configured values *and* token-shaped strings. |
| A write to `main` | Hard-refused server-side for `main`, `master`, `production`, `prod`, `develop`, `staging`, `release/*`, your repo's real default branch, and anything in `PROTECTED_BRANCHES`. |
| Repo wipe via the Git Data API | A `base_tree` assertion in `commit.ts`, covered by a test. The one legitimate parentless commit is quarantined in a helper that takes no branch argument. |
| Repo targeting | Every `repo` argument is validated as `owner/name` via `resolveTargetRepo()`; no tool accepts arbitrary URLs or SSRF targets. |

### What it does NOT protect against

- A single shared secret means anyone holding it has full tool access. **One deployment per person.** Do not share your URL + token with a teammate; they would be committing as you.
- The in-memory rate limiter is best-effort only — Vercel runs many instances. Authentication is the real control.
- A Vercel personal token cannot be scoped to one project. Kodex only reads deployments/logs and (only when you call `create_repo` with `link_vercel: true`) creates a project via `POST /v10/projects`, but a leaked token could do more. Scope it to a team containing only the relevant projects, or omit it.

### Checklist

```
[ ] DASHBOARD_PASSWORD is set (>= 8 chars) and different from MCP_AUTH_SECRET
[ ] MCP_AUTH_SECRET is 32+ random bytes from openssl/node — not a password you invented
[ ] GITHUB_TOKEN is scoped to only the repositories you want Kodex to touch
[ ] Its permissions are Contents RW, Metadata R, Pull requests RW (+ optional Checks/Actions R)
[ ] Branch protection is enabled on main in GitHub (Settings → Rules)
[ ] ALLOW_MERGE is false (default) or you use the DASHBOARD_PASSWORD-locked /merge 1-click gate
[ ] STAGING_DB_URL, if set, points at a THROWAWAY database
[ ] A Spend Limit is set on your Vercel account
[ ] The dashboard at / is healthy
[ ] You have NOT shared your MCP URL + token with anyone else
```

If the secret leaks: change `MCP_AUTH_SECRET` in Vercel and redeploy (~60s), revoke the GitHub PAT and the Vercel token, then review recent commits on your `*/`-prefixed branches.

## Environment variables

See [`.env.example`](.env.example) for the annotated list. The core ones are `DASHBOARD_PASSWORD`, `MCP_AUTH_SECRET`, and `GITHUB_TOKEN` (with `KODEX_VERCEL_TOKEN`, `GITHUB_REPO`, and `KODEX_VERCEL_PROJECT_ID` optional). `tools/list` dynamically exposes only tools for integrations that are actually connected.

Two worth knowing about:

- **`BRANCH_PREFIX`** — leave blank for per-AI branches (`claude/…`, `gemini/…`). Set it to force one prefix for everyone.
- **`PROTECTED_BRANCHES`** — **merges with** the built-in list. It can only ever add protection, never remove it.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Client shows 0 tools | wrong/missing bearer header | verify with the `curl` above |
| Every call **401** | the server HAS a secret; your client sends the wrong one | compare the fingerprint on `/` with your client config |
| Every call **503** | the server has NO `MCP_AUTH_SECRET` | add it in Vercel → Environment Variables → Redeploy. 503 is always a server problem. |
| `PENDING_CREATION` forever | Vercel project not linked to the repo, or an `ignoreCommand` skipped the branch | dashboard check "Vercel project" |
| `NOT_FOUND` on Vercel calls | team project with `KODEX_VERCEL_TEAM_ID` unset | set it |
| `inspect_db_schema` fails / `ENOENT … pglite.wasm` | WASM not traced into the function bundle | check `outputFileTracingIncludes` in `next.config.ts`; run the dashboard self-test |
| Commits succeed, no deployment | "Automatic deployments from Git" is off | Vercel → Project → Settings → Git |
| `PROTECTED_BRANCH` on a branch you expected to work | it matches a built-in pattern (`dev`, `staging`, `release/*`) | pick a different slug |
| Build logs are empty | the deployment is `QUEUED`/`CANCELED`, not `ERROR` | only call `get_build_logs` on `ERROR` |
| SQL works in the sandbox, fails in Supabase | an extension or `auth.*` object the shim faked | read the migration's warnings; try Mode B |
| Tool times out at ~25s | long ledger, cold WASM | `generate_migration_file` to checkpoint, then start a new session |
| `next build` fails on WASM | a bundler fighting Turbopack | there is no `webpack` key in `next.config.ts`; keep it that way |

## FAQ

- **Does this cost anything?** No. Vercel Hobby plus free tokens.
- **Can my team share one?** No — single-user by design. Each person forks.
- **Can I use several AIs?** Yes. Each gets its own `<name>/*` branches and `ai/<name>/` workspace. That is the point.
- **Does it work with GitLab / Netlify / Railway?** Not in v1.
- **Can it merge to `main` for me?** Only with `ALLOW_MERGE=true` (off by default) — and even then, `merge_pr` never merges directly from an AI call; it runs CI + Vercel readiness gates and issues a 10-minute `/merge` approval link requiring `DASHBOARD_PASSWORD`.
- **Does it send my code anywhere?** Only to GitHub (`api.github.com`), Vercel (`api.vercel.com`), and — when you call `inspect_preview_url` — your own project-verified Vercel preview host (`*.vercel.app` or linked project domain) with strict SSRF checks and `redirect: "manual"`. No telemetry, no third parties.

## Development

```bash
cp .env.example .env.local
npm install
npm run dev            # http://localhost:3000
npm test               # guards, auth, compiler, log extraction, schema budget
npm run typecheck
npm run mcp:inspect    # MCP Inspector against localhost:3000/api/mcp
```

The [`plan/`](plan/) directory contains the full design documents — architecture, tool specification, the database sandbox design, the Vercel auto-debug loop, the threat model, and the launch plan. They are the best onboarding material in the repo.

## Contribute

**Improve Kodex with Kodex.** Connect your AI to this repository through your own Kodex deployment, build the feature you wish existed, and open a pull request so every user gets it.

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: the tool count is a budget, guard rails are not negotiable, and every new guard needs its test. Participation is covered by the [Code of Conduct](CODE_OF_CONDUCT.md), and notable changes are listed in the [changelog](CHANGELOG.md).

Found a security vulnerability? Please do not open a public issue — report it privately as described in [SECURITY.md](SECURITY.md).

## Roadmap

| Version | Theme |
|---|---|
| v1.0 *(shipped)* | Multi-repo GitHub + auto-matched Vercel + per-repo PGlite DB sandbox, built-in stateless OAuth 2.0 + Bearer auth, locked dashboard |
| v1.1 *(current)* | Up to 19 tools (<4.5k tokens): surgical `patch` commits, `get_ci_checks`, `inspect_preview_url`, `get_runtime_logs`, `read_ai_handoffs`, and 1-click `/merge` HMAC approval gate |
| v1.2 | Per-project Vercel Protection Bypass auto-resolution; more build-log parsers (Vite, Astro, SvelteKit, Remix); better Prisma/Drizzle bootstrap |
| v1.3 | Netlify + Cloudflare Pages adapters behind the same tool names; Docker / Node self-host guide |
| v2.0 | Multi-user team mode with per-user RBAC, audit logs, and per-repo token allow-lists |

## License

MIT © Kodex MCP contributors — see [LICENSE](LICENSE).

Not affiliated with Google, Anthropic, OpenAI, DeepSeek, Anysphere, Microsoft, Vercel, GitHub or Supabase. "MCP" is an open protocol; client names and logos are used nominatively to show compatibility.

**No warranty.** This tool writes to your repository. Review its pull requests.
