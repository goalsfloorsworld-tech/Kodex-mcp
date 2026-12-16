# 05 — Vercel Preview & The Auto-Debug Loop

Two mechanisms: an **atomic multi-file commit** via the GitHub Git Data API, and a **deployment watcher + log extractor** via the Vercel REST API. Together they close the loop.

---

## 1. Why the Git Data API and not the Contents API

| | Contents API (`PUT /repos/{o}/{r}/contents/{path}`) | **Git Data API** |
|---|---|---|
| Files per commit | 1 | unlimited (practically 60 by our cap) |
| Atomicity across files | ✗ — a failure mid-way leaves a half-applied repo | ✓ — nothing is visible until the ref moves |
| Deployments triggered | **N** (one per file) → N queued builds on Hobby, each cancelling the last | **1** |
| History | `Update a.ts`, `Update b.ts`, `Update c.ts` | `feat: add billing flow` |
| Deletes + renames in the same change | separate calls | same tree |
| Round trips for 10 files | 10 (+10 pre-reads for SHAs) | 14 (10 blobs in parallel + 4 serial) |

The Hobby-plan point is decisive: 10 sequential commits means Vercel queues 10 builds, cancels 9, and the SHA the model is polling for may never produce a `READY` deployment.

---

## 2. Atomic multi-file commit — exact API flow

### 2.1 The five steps

```
Step 0  GET  /repos/{owner}/{repo}/git/ref/heads/{branch}
        → { object: { sha: HEAD_SHA } }
        Optimistic lock: if args.expected_head_sha && HEAD_SHA !== expected → CONFLICT.

Step 1  GET  /repos/{owner}/{repo}/git/commits/{HEAD_SHA}
        → { tree: { sha: BASE_TREE_SHA } }

Step 2  POST /repos/{owner}/{repo}/git/blobs            (one per upserted file, concurrency 6)
        body: { content: "<utf8 or base64>", encoding: "utf-8" | "base64" }
        → { sha: BLOB_SHA }

Step 3  POST /repos/{owner}/{repo}/git/trees
        body: {
          base_tree: BASE_TREE_SHA,
          tree: [
            { path: "app/api/billing/route.ts", mode: "100644", type: "blob", sha: BLOB_SHA_1 },
            { path: "scripts/seed.sh",          mode: "100755", type: "blob", sha: BLOB_SHA_2 },
            { path: "lib/old-billing.ts",       mode: "100644", type: "blob", sha: null }   // DELETE
          ]
        }
        → { sha: NEW_TREE_SHA }

Step 4  POST /repos/{owner}/{repo}/git/commits
        body: { message, tree: NEW_TREE_SHA, parents: [HEAD_SHA] }
        → { sha: NEW_COMMIT_SHA }

Step 5  PATCH /repos/{owner}/{repo}/git/refs/heads/{branch}
        body: { sha: NEW_COMMIT_SHA, force: false }
        → ref updated.  ← The ONLY observable mutation. Webhook fires. Vercel builds.
```

### 2.2 Tree-entry reference

| Field | Values | Note |
|---|---|---|
| `mode` | `100644` file · `100755` executable · `120000` symlink · `040000` subdir · `160000` submodule | Getting this wrong on a shell script means the build can't run it. |
| `type` | `blob` · `tree` · `commit` | |
| `sha` | blob SHA, or **`null` to delete** | `sha: null` is the delete mechanism. Must be `null`, not omitted. |
| `content` | inline alternative to `sha` | ≤ 1 MB, UTF-8 only. We always use blobs — binary-safe and the size headroom is better. |

`base_tree` makes the new tree a **delta**: unlisted paths are inherited. Omitting `base_tree` would create a tree containing *only* the listed files — i.e. it would delete the entire rest of the repo. This is the single most dangerous mistake available in this API, so `lib/github/commit.ts` asserts `base_tree` is non-empty before the call and the unit test covers it.

**The one legitimate exception lives somewhere else.** Initialising the orphan ledger branch `kodex/sessions` genuinely needs `parents: []` and no `base_tree` — an orphan branch shares no history and no tree. That code is quarantined in `lib/github/branch.ts` as `ensureLedgerBranch()`, which takes **no branch argument** (the name is a module constant) and is never reachable from `commit_multiple_files`. `commit.ts` keeps its invariant unconditionally; see `04-…md` §3.3 for the helper.

### 2.3 Edge cases, all of which will happen

| Case | Detection | Handling |
|---|---|---|
| **Empty repo** (no commits) | `GET /git/ref` → 409 "Git Repository is empty" | Refuse with `NOT_FOUND`: "This repository has no commits. Push an initial commit before using Kodex." The parentless-commit path exists only in `branch.ts`'s ledger helper and is deliberately not reachable from here. |
| **Branch moved under us** | step 5 → 422 "Update is not a fast forward" | Retry the whole sequence once from step 0 (the blobs are already uploaded and are reused — blob SHAs are content-addressed). Second failure → `CONFLICT` with the new head SHA so the model can re-read and re-apply. |
| **Binary file** | `encoding: "base64"` from the caller, or NUL bytes detected | Blob with `encoding:"base64"`. Never attempt UTF-8 decode. |
| **File > 1 MB** | byte length | Blobs accept up to 100 MB, but we cap at 1 MB/file, 8 MB/commit — anything larger belongs in object storage, and the AI should not be generating it. |
| **Path traversal** | `..`, leading `/`, `\`, NUL | Rejected by `assertPathAllowed`. |
| **Duplicate paths in one call** | pre-scan | Last wins; a warning is returned so the model knows one of its edits was shadowed. |
| **No-op commit** (content identical) | compare blob SHAs to the base tree | Skip the commit and return `{ ok:true, no_op:true, commit_sha: HEAD_SHA }`. Prevents an empty commit that triggers a pointless build and wastes a self-heal attempt. |
| **Rate limited** | 403 + `x-ratelimit-remaining: 0` | `@octokit/plugin-throttling` waits and retries once; a second hit returns `RATE_LIMITED` with `x-ratelimit-reset`. |
| **Secondary rate limit** | 403 + `retry-after` | Same plugin; honours `retry-after`. |
| **Protected branch rule on GitHub** | step 5 → 422 with a rules message | Surface GitHub's own message verbatim — it is more informative than ours. |
| **> 60 files** | pre-check | `BUDGET_EXCEEDED`: "Split into multiple commits on the same branch." |
| **CRLF / trailing newline churn** | — | Content is written byte-exact as the model supplies it. We do not normalise line endings — doing so would corrupt `.bat`/`.ps1` files and produce phantom diffs. |

### 2.4 Reference implementation sketch

```ts
// lib/github/commit.ts
export async function commitMultipleFiles(args: CommitArgs) {
  assertBranchAllowed(args.branch);
  for (const f of args.files) assertPathAllowed(f.path, { forWrite: true });
  scanForSecrets(args.files);                       // throws ToolError BLOCKED_PATH

  const gh = ghClient();
  const [owner, repo] = env.GITHUB_REPO.split("/");

  return await withRetryOnConflict(async () => {
    const ref  = await gh.rest.git.getRef({ owner, repo, ref: `heads/${args.branch}` });
    const head = ref.data.object.sha;
    if (args.expected_head_sha && head !== args.expected_head_sha) {
      throw new ToolError("CONFLICT",
        `Branch moved: expected ${args.expected_head_sha.slice(0,7)}, found ${head.slice(0,7)}.`,
        "Re-read the files with read_files_batch at this ref, re-apply your edits, and commit again.");
    }

    const base = await gh.rest.git.getCommit({ owner, repo, commit_sha: head });
    const baseTree = base.data.tree.sha;

    const upserts = args.files.filter(f => f.operation !== "delete");
    const blobs = await pMap(upserts, async f => {
      const { data } = await gh.rest.git.createBlob({
        owner, repo, content: f.content!, encoding: f.encoding ?? "utf-8",
      });
      return { path: f.path, sha: data.sha, mode: f.mode ?? "100644" };
    }, { concurrency: 6 });

    const tree = [
      ...blobs.map(b => ({ path: b.path, mode: b.mode, type: "blob" as const, sha: b.sha })),
      ...args.files.filter(f => f.operation === "delete")
                   .map(f => ({ path: f.path, mode: "100644" as const, type: "blob" as const, sha: null })),
    ];

    if (await isNoOp(gh, owner, repo, baseTree, tree)) {
      return { ok: true, no_op: true, commit_sha: head };
    }

    const newTree = await gh.rest.git.createTree({ owner, repo, base_tree: baseTree, tree });
    const commit  = await gh.rest.git.createCommit({
      owner, repo, message: args.message, tree: newTree.data.sha, parents: [head],
    });
    await gh.rest.git.updateRef({
      owner, repo, ref: `heads/${args.branch}`, sha: commit.data.sha, force: false,
    });
    return { ok: true, commit_sha: commit.data.sha, parent_sha: head };
  });
}
```

---

## 3. What happens between the commit and the deployment

```
PATCH /git/refs  ──→  GitHub ref updated
                        │
                        ↓  (push webhook, typically 1“5 s)
                   Vercel Git integration
                        │
                        ↓  (deployment record created, typically 2“15 s after the push)
                   Deployment: QUEUED
                        │
                        ↓
                   INITIALIZING → BUILDING → READY | ERROR | CANCELED
```

**There is a real race:** the model will often call `get_preview_deployment` within 1“2 s of the commit, before Vercel has registered a deployment at all. That is what the `PENDING_CREATION` state exists for — it is a normal part of the flow, not an error, and it is reported with a diagnostic checklist so a genuinely broken Git integration is distinguishable from ordinary latency.

Things that legitimately produce "no deployment, ever":
- The Vercel project is not connected to the repo.
- "Automatic deployments from Git" is off.
- The app's `vercel.json` has an `ignoreCommand` that skipped this commit (very common with Turborepo/monorepo setups).
- The branch matches an ignored-branch pattern in Project Settings → Git.
- The push was to a fork the project does not track.

`PENDING_CREATION` is returned for ~45 s of accumulated polling; after that the message escalates to include the full checklist and stops suggesting another poll.

---

## 4. Finding and watching the deployment

### 4.1 Resolve the deployment

```http
GET https://api.vercel.com/v7/deployments
      ?projectId={KODEX_VERCEL_PROJECT_ID}
      &sha={commit_sha}
      &limit=5
      &teamId={KODEX_VERCEL_TEAM_ID}        # only when the project belongs to a team
Authorization: Bearer {KODEX_VERCEL_TOKEN}
```

Verified parameters on `/v7/deployments`: `app`, `from`, `to`, `since`, `until`, `limit`, `projectId`, `projectIds`, `ids`, `target`, `state`, **`branch`**, **`sha`**, `users`, `creators`, `rollbackCandidate`, `teamId`, `slug`, plus `meta-<key>=<value>` filters.

- **`sha` is the right filter.** It matches `gitSource.sha`, `meta.githubCommitSha`, and the GitLab/Bitbucket equivalents. Precise — no "latest deployment" ambiguity.
- `branch` matches `gitSource.ref` / `meta.githubCommitRef`. Used only when the caller has no SHA.
- Note the version: **listing is `/v7`**, fetching one deployment is **`/v13`**. Mixing them up is a 404 that looks like "deployment not found".

Response: `{ deployments: [...], pagination: { count, next, prev } }`. Each entry carries `uid`, `name`, `url`, `created`, `state`, `readyState`, `target`, `inspectorUrl`, `errorCode`, `errorMessage`, `meta`.

**Selection rule** when several deployments share a SHA (redeploys, or a push that also updated a PR):
1. Prefer `target: null` (preview) over `production`.
2. Prefer the newest `created`.
3. If the newest is `CANCELED` and an older one is `READY`, return the `READY` one and note that a newer build was cancelled.

### 4.2 Poll one deployment

```http
GET https://api.vercel.com/v13/deployments/{uid}?withGitRepoInfo=true&teamId=…
```

Fields we use: `readyState`, `readySubstate`, `readyStateReason`, `url`, `inspectorUrl`, `target`, `errorCode`, `errorMessage`, `errorLink`, `errorStep`, `aliasError`, `oomReport`, `duration.{startTime,endTime,timeToReady}`, `meta.*`, `gitSource.*`.

### 4.3 State machine

| `readyState` | Terminal | Kodex action |
|---|---|---|
| `QUEUED` | no | keep polling; surfaced as `BUILDING` to the model to keep its logic simple |
| `INITIALIZING` | no | keep polling |
| `BUILDING` | no | keep polling |
| `READY` | **yes** | return `preview_url` built from `url` |
| `ERROR` | **yes** | return `ERROR` + `error_code` and direct the model to `get_build_logs` |
| `CANCELED` | **yes** | return `CANCELED`: "A newer commit superseded this build. Poll the newest commit_sha instead." |
| `BLOCKED` | **yes** | return `BLOCKED`: usually a spending/concurrency limit. Not fixable by the model — tell the human. |
| *(no record)* | no | `PENDING_CREATION` |

### 4.4 Polling strategy — fitting inside `maxDuration: 300`

```ts
const BACKOFF_MS = [3_000, 3_000, 5_000, 5_000, 8_000, 8_000, 10_000];  // then 10s forever
const HARD_DEADLINE_MS = 170_000;    // well inside maxDuration=300
const budgetMs = Math.min(args.wait_seconds * 1000, LIMITS.POLL_MAX_WAIT_S * 1000);
const deadline = Date.now() + Math.min(budgetMs, HARD_DEADLINE_MS);

let i = 0;
while (Date.now() < deadline) {
  const d = await getDeployment(uid, { signal: abortAt(deadline) });
  if (TERMINAL.has(d.readyState)) return terminalResult(d);
  await sleep(BACKOFF_MS[Math.min(i++, BACKOFF_MS.length - 1)]);
}
return { ok: true, state: "BUILDING", elapsed_seconds, poll_again_in: 15,
         next_step: "Call get_preview_deployment again with the same commit_sha." };
```

Three rules that matter:
1. **Never block for the full 300 s.** 170 s internal ceiling leaves room for the response to serialise and for client-side timeouts (many MCP clients give up at 60“120 s). `wait_seconds` is additionally capped at 120.
2. **Hand control back to the model.** A typical Next.js build on Hobby is 40“90 s, so one call with `wait_seconds: 45` usually finishes it; anything longer is better expressed as the model deciding to wait again.
3. **Every `fetch` carries an `AbortController`** tied to the deadline. A hung Vercel call must not consume the function's whole budget.

### 4.5 Building the preview URL

`deployment.url` is the bare hostname (`storefront-abc123-acme.vercel.app`), no scheme. Always prefix `https://`.

Two useful forms:
- **Commit-specific:** `https://{deployment.url}` — immutable, always points at this exact build.
- **Branch alias:** `https://{project}-git-{branch-slug}-{team}.vercel.app` — stable across commits, nicer for a human to keep open in a tab.

Branch slugging: lowercase, `/` and `_` → `-`, non-alphanumerics stripped, truncated to 63 chars with a hash suffix if it overflows. Both are returned; the branch alias is labelled as the one to share with the human.

**Deployment Protection.** If the project has Vercel Authentication enabled on previews, the URL returns a 401 login page to anyone not signed in to the Vercel team. Detection: a `HEAD` on the preview URL returning 401 with `x-vercel-protection`. In that case we add:
```json
"note": "This preview is protected by Vercel Authentication. The user must be signed in to the Vercel team to open it, or you can add a Protection Bypass for Automation secret (Project Settings -> Deployment Protection) and pass it as ?x-vercel-protection-bypass=<secret>."
```
Optional env `KODEX_VERCEL_PROTECTION_BYPASS` — when set, it is appended to returned URLs. Default previews on Hobby are public, so this is an edge case, but it is a confusing one when it hits.

---

## 5. Build-log extraction

### 5.1 The endpoint

```http
GET https://api.vercel.com/v3/deployments/{idOrUrl}/events
      ?builds=1
      &limit=-1
      &direction=backward
      &teamId=…
Authorization: Bearer {KODEX_VERCEL_TOKEN}
```

- `limit=-1` returns all available logs.
- `direction=backward` puts the newest first — errors cluster at the end of a build, so this front-loads the useful material and lets us stop early.
- `builds=1` scopes to build events rather than runtime.
- `follow=1` streams live; **we do not use it** — a streaming response is a liability inside a bounded serverless call.
- Response can be `application/json` (array) or `application/stream+json`. Handle both: if the content type is the stream form, read the body and parse NDJSON.

Event shape (both variants occur in the wild — handle them):
```jsonc
// nested
{ "type": "stderr", "created": 1765463400000,
  "payload": { "deploymentId": "dpl_…", "id": "…", "date": 1765463400000,
               "serial": "…", "text": "Type error: …", "info": {"name":"…","type":"…"} } }
// flat
{ "type": "stderr", "date": 1765463400000, "deploymentId": "dpl_…",
  "id": "…", "serial": "…", "text": "Type error: …", "level": "error" }
```
Normalise both to `{ ts, type, text, level }` in `lib/vercel/logs.ts` before anything else touches them.

Known `type` values: `command`, `delimiter`, `deployment-state`, `edge-function-invocation`, `exit`, `fatal`, `metric`, `middleware`, `middleware-invocation`, `report`, `stderr`, `stdout`, `alias-assigned`.

### 5.2 Extraction pipeline (`mode: "errors"`)

```
raw events (newest first)
 1. normalise           → { ts, type, text, level }
 2. stripAnsi           → remove \x1b[...m and cursor codes (Next's output is heavily coloured)
 3. keep                → type ∈ {stderr, fatal, exit} ∪ stdout matching ERROR_SIGNATURES
 4. rank                → score each line (table below)
 5. window              → ±(3 before, 6 after) around each score ≥ 50 primary hit
 6. dedupe              → collapse identical lines; "… (×3)"; drop repeated webpack/turbopack blocks
 7. parse               → structured { file, line, column, code, message }
 8. truncate            → 400 chars/line, max_lines total (default 60)
 9. reorder             → chronological for readability
10. redact              → scrub env values + token-shaped strings
```

### 5.3 Signature table

| Pattern | Score | Produces structure |
|---|---|---|
| `/^\s*Failed to compile/` | 100 | marks the start of the TS/webpack block |
| `/^\.\/(.+):(\d+):(\d+)$/` | 95 | `file`, `line`, `column` (Next's TS error header) |
| `/^Type error:\s*(.+)$/` | 95 | `message` |
| `/\berror TS(\d{4,5}):\s*(.+)/` | 95 | `code`, `message` |
| `/Module not found:\s*(.+)/` | 90 | `message` — usually a missing dependency or a bad import path |
| `/Cannot find (module|name) '(.+?)'/` | 90 | `message` |
| `/^(SyntaxError|ReferenceError|TypeError|RangeError):/` | 85 | runtime error during prerender |
| `/Error: Command "(.+)" exited with (\d+)/` | 80 | the build's exit cause |
| `/npm ERR!|ERR_PNPM_|yarn error/` | 75 | package-manager failure |
| `/ELIFECYCLE|ENOENT|EACCES/` | 70 | |
| `/^\s{2,}at .+\(.+:\d+:\d+\)$/` | 40 | stack frames — kept only within a window of a ≥ 50 hit |
| `/warning|deprecated|⚠/i` | 10 | dropped unless nothing scored higher |

### 5.4 Structured error extraction — the payoff

Next.js build failures have a stable shape:

```
Failed to compile.

./app/api/billing/route.ts:23:11
Type error: Argument of type 'string' is not assignable to parameter of type 'number'.

  21 |   const amount = body.amount;
  22 |
> 23 |   await charge(amount);
     |           ^
  24 | }
```

The parser produces:
```json
{ "file": "app/api/billing/route.ts", "line": 23, "column": 11,
  "code": "TS2345",
  "message": "Argument of type 'string' is not assignable to parameter of type 'number'.",
  "snippet": ["21 |   const amount = body.amount;", "> 23 |   await charge(amount);"] }
```

With `file` + `line` + `message`, the model can go straight to `read_files_batch({paths:["app/api/billing/route.ts"], line_range:{"app/api/billing/route.ts":[10,40]}})` and fix it — **without reading the log at all**. That is the difference between a 400-token round trip and a 6,000-token one.

Other build systems are covered by the same mechanism with different parsers: Vite (`[vite]: Rollup failed to resolve import`), ESLint (`/^\s*\d+:\d+\s+error\s+/`), Rust/Go/Python builds, and a generic fallback that returns the highest-scoring 40 lines.

### 5.5 Redaction (non-negotiable)

Build logs routinely contain env var names, and occasionally values (a `console.log(process.env)` in a build script, a framework dumping its config). Before any log leaves the function:
- replace every exact occurrence of `secretValues()` with `[REDACTED:VAR_NAME]`
- replace token-shaped strings regardless of origin: `ghp_[A-Za-z0-9]{36,}`, `github_pat_[A-Za-z0-9_]{50,}`, `sk-[A-Za-z0-9]{20,}`, `eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+` (JWT), `postgres(ql)?://[^:]+:[^@]+@`, `AKIA[0-9A-Z]{16}`, `xox[baprs]-[A-Za-z0-9-]+`
- never echo request headers

Covered by `tests/log-extraction.test.ts` with fixtures that deliberately contain each pattern.

---

## 6. The auto-debug loop

### 6.1 State machine

```
            ┌──────────────────┐
            │ commit_multiple_ │→──────────────────────────┐
            │     files        │                           │
            └────────┬─────────┘                           │
                     │ commit_sha                          │
                     ↓                                     │
          ┌─────────────────────┐                          │
          │ get_preview_        │                          │
     ┌───→│   deployment        │                          │
     │    └──┬───────┬───────┬──┘                          │
     │       │       │       │                             │
 BUILDING    │    READY    ERROR                           │
 /PENDING ───┘       │       │                             │
                     │       ↓                             │
                     │  ┌──────────────┐                   │
                     │  │get_build_logs│                   │
                     │  └──────┬───────┘                   │
                     │         │ {file, line, message}     │
                     │         ↓                           │
                     │  ┌──────────────────┐               │
                     │  │ read_files_batch │               │
                     │  │ (line_range)     │               │
                     │  └──────┬───────────┘               │
                     │         │                           │
                     │         ↓                           │
                     │    attempts < MAX_SELF_HEAL? ────yes─┘
                     │         │ no
                     │         ↓
                     │   STOP. Report to human with the error,
                     │   what was tried, and the inspector URL.
                     ↓
          Hand preview_url to the human.
```

### 6.2 Attempt budget

`MAX_SELF_HEAL_ATTEMPTS` (default **3**), advertised via `get_setup_status` and in the server `instructions`. The server does not enforce it mechanically — it has no persistent per-task counter and faking one would be unreliable — but it does the next best thing: **`get_build_logs` returns an `attempt_hint`** derived from how many failed deployments exist for the branch:

```json
{ "branch_failed_deployments": 3,
  "attempt_hint": "This branch has 3 consecutive failed builds. Stop auto-fixing and report to the user: repeated failures usually mean a missing env var, a missing dependency, or a wrong assumption about the codebase — not a typo." }
```

That number is real (one `/v7/deployments?branch=…&state=ERROR` call) and it is the single most effective guard against the model burning tokens in a loop.

### 6.3 Failure classes the loop should *not* retry

`get_build_logs` classifies and says so explicitly:

| Class | Signature | Verdict |
|---|---|---|
| **Fixable in code** | TS errors, missing import, syntax, lint | ✅ retry |
| **Missing dependency** | `Module not found: Can't resolve 'x'` where `x` is not relative | ⚠️ fixable — add to `package.json`, but warn that a lockfile is not updated |
| **Missing env var** | `Environment variable X is not defined`, `supabaseUrl is required`, `Invalid API key` | ❌ **stop** — "Only the user can add this in Vercel Project Settings → Environment Variables." |
| **Build-command / config** | `Command "x" not found`, wrong `outputDirectory` | ❌ stop — project settings, not code |
| **Resource** | `JavaScript heap out of memory`, `oomReport` present | ❌ stop — needs a plan/memory change |
| **Quota / billing** | `BLOCKED`, concurrency or spend limit | ❌ stop — account-level |
| **Flake** | `ECONNRESET`, `ETIMEDOUT`, registry 5xx | ðŸ” retry **once** by re-committing an empty-ish change or asking the user to redeploy |

The response carries `"classification": "missing_env_var"` and `"retryable": false`, so the model does not have to infer it from prose.

### 6.4 Worked example

```
t+0s    commit_multiple_files(branch=claude/add-billing, 3 files)
        → commit_sha a1b2c3d

t+2s    get_preview_deployment(sha=a1b2c3d, wait_seconds=45)
        → PENDING_CREATION, poll_again_in 15

t+18s   get_preview_deployment(sha=a1b2c3d, wait_seconds=60)
        → ERROR, dpl_9xK, error_code BUILD_FAILED

t+20s   get_build_logs(dpl_9xK, mode=errors)
        → classification: "code_error", retryable: true
          primary_error: app/api/billing/route.ts:23:11 TS2345
          branch_failed_deployments: 1

t+21s   read_files_batch(["app/api/billing/route.ts"], line_range {…:[10,40]})
        → 30 lines

t+24s   commit_multiple_files(branch=claude/add-billing, 1 file,
                              expected_head_sha=a1b2c3d)
        → commit_sha b2c3d4e

t+26s   get_preview_deployment(sha=b2c3d4e, wait_seconds=90)
        → READY, https://storefront-git-claude-add-billing-acme.vercel.app

t+120s  "Your preview is live: <url>. One build failed on a type error in the
         billing route (amount was a string); I fixed it and the rebuild is green.
         Shall I open the PR?"
```

Two builds, six tool calls, zero human intervention until the review. That is the product.

---

## 7. Vercel client details

```ts
// lib/vercel/client.ts
const BASE = "https://api.vercel.com";

export async function vercelFetch<T>(path: string, init: RequestInit & { deadline?: number } = {}) {
  if (!env.KODEX_VERCEL_TOKEN) {
    throw new ToolError("NOT_CONFIGURED",
      "KODEX_VERCEL_TOKEN is not set, so preview tools are unavailable.",
      "Add KODEX_VERCEL_TOKEN in this server's Vercel project settings, then redeploy.");
  }
  const url = new URL(path, BASE);
  if (env.KODEX_VERCEL_TEAM_ID) url.searchParams.set("teamId", env.KODEX_VERCEL_TEAM_ID);

  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), Math.max(1_000, (init.deadline ?? Date.now() + 20_000) - Date.now()));
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctl.signal,
      headers: { Authorization: `Bearer ${env.KODEX_VERCEL_TOKEN}`,
                 "Content-Type": "application/json", ...init.headers },
    });
    if (res.status === 401) throw new ToolError("NOT_CONFIGURED",
      "Vercel rejected the token (401).", "Regenerate KODEX_VERCEL_TOKEN and check KODEX_VERCEL_TEAM_ID.");
    if (res.status === 403) throw new ToolError("NOT_CONFIGURED",
      "Vercel returned 403.", "The token lacks access to this project/team. Check KODEX_VERCEL_TEAM_ID.");
    if (res.status === 404) throw new ToolError("NOT_FOUND",
      "Vercel resource not found.", "Check KODEX_VERCEL_PROJECT_ID (Project Settings -> General -> Project ID).");
    if (res.status === 429) throw new ToolError("RATE_LIMITED",
      "Vercel rate limit.", `Retry after ${res.headers.get("retry-after") ?? "60"}s.`);
    if (!res.ok) throw new ToolError("UPSTREAM_ERROR", `Vercel ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  } finally { clearTimeout(t); }
}
```

`teamId` is appended to **every** call. Forgetting it on a team-owned project produces a 404 that reads like "your project ID is wrong" and costs an hour of debugging — so it is centralised here and nowhere else.

### 7.1 Endpoint summary

| Purpose | Method + path | Key params |
|---|---|---|
| Find deployment by commit | `GET /v7/deployments` | `projectId`, `sha`, `branch`, `target`, `state`, `limit`, `teamId` |
| Deployment detail | `GET /v13/deployments/{idOrUrl}` | `withGitRepoInfo`, `teamId` |
| Build logs | `GET /v3/deployments/{idOrUrl}/events` | `builds=1`, `limit=-1`, `direction=backward`, `since`, `until`, `teamId` |
| Token validation (dashboard) | `GET /v2/user` | — |
| Project validation (dashboard) | `GET /v9/projects/{idOrName}` | `teamId` |
| Runtime logs (v1.1) | `GET /v1/projects/{p}/deployments/{d}/runtime-logs` | `teamId` — bounded NDJSON stream (`vercelStreamFetch`) with level/path/time filters |
