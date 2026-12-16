# 03 — MCP Tools Specification

**Up to 19 tools (18 by default). Target: < 4,500 tokens of combined schema.** (The official GitHub MCP ships 80+ tools / 15–40k tokens before any work is done. Keeping the tool list small *is* the feature.)

`tools/list` is **dynamically filtered per request** via `RuntimeConfig` (`lib/config/runtime.ts`):
- **GitHub tools (10)** (`list_repos`, `create_repo`, `scan_repo_structure`, `read_files_batch`, `search_code`, `create_branch`, `commit_multiple_files`, `create_or_merge_pr`, `read_ai_handoffs`, `get_ci_checks`) are exposed only when `GITHUB_TOKEN` is set. Target repo is resolved per call (`args.repo` → `GITHUB_REPO` fallback → auto-select if 1 pushable repo).
- **Merge gate tool (1)** (`merge_pr`, `destructiveHint: true`) is exposed **only** when `GITHUB_TOKEN` is set AND `ALLOW_MERGE=true` (never merges directly; mints a 10m `/merge` approval link behind `DASHBOARD_PASSWORD`).
- **Vercel tools (4)** (`get_preview_deployment`, `get_build_logs`, `inspect_preview_url`, `get_runtime_logs`) are exposed only when `KODEX_VERCEL_TOKEN` is set, and auto-match the repo's linked Vercel project (`GET /v9/projects`).
- **DB sandbox tools (3)** are exposed when `GITHUB_TOKEN` or `STAGING_DB_URL` is configured, with all caches and `kodex/sessions` ledgers strictly isolated per `owner/repo`.
- **`get_setup_status` (1)** is always exposed.
- **`SERVER_INSTRUCTIONS`** omits Vercel workflow guidance when Vercel is disconnected, and teaches `operation: "patch"`, `read_ai_handoffs`, verification (`inspect_preview_url`, `get_ci_checks`, `get_runtime_logs`), and `/merge` gating.

---

## 0. Conventions that apply to every tool

### 0.1 Registration form (`mcp-handler@2` / MCP SDK v2)

```ts
server.registerTool(
  "tool_name",
  {
    title: "Human Title",
    description: "...",            // <= 300 chars; the model reads this every turn
    inputSchema: z.object({ ... }),// FULL Standard Schema, not a raw shape
  },
  async (args, ctx) => respond(payload),
);
```

### 0.2 Response envelope

Every tool returns through `lib/mcp/respond.ts`:

```ts
export function ok<T>(payload: T) {
  const redacted = redactSecrets(payload);
  const shaped   = enforceResponseBudget(redacted);     // LIMITS.RESPONSE_MAX_BYTES
  return {
    content: [{ type: "text" as const, text: JSON.stringify(shaped) }],
    structuredContent: shaped,
  };
}

export function fail(code: ToolErrorCode, message: string, fix?: string) {
  return {
    isError: true,
    content: [{ type: "text" as const,
      text: JSON.stringify({ ok: false, error: code, message, fix }) }],
  };
}
```

**Errors are returned, never thrown.** A thrown error becomes an opaque JSON-RPC internal error the model cannot act on. A returned `isError` result with a `fix` hint is something it can recover from in one turn.

### 0.3 Error taxonomy (`lib/mcp/errors.ts`)

| Code | Meaning | `fix` hint given to the model |
|---|---|---|
| `NOT_CONFIGURED` | Required env var missing | "Set KODEX_VERCEL_TOKEN in your Vercel project env vars, then redeploy." |
| `PROTECTED_BRANCH` | Write attempted on a protected branch | "Call create_branch to make a preview/* branch, then retry the commit there." |
| `BLOCKED_PATH` | Secret/binary/ignored path | "This path is blocked by policy and cannot be read. Do not retry." |
| `NOT_FOUND` | Repo/file/branch/deployment missing | "Call scan_repo_structure to list real paths." |
| `CONFLICT` | Non-fast-forward / branch exists / PR exists | "Pass `force:true` or use the existing branch." |
| `RATE_LIMITED` | GitHub/Vercel 403/429 | "Retry after {n}s." |
| `UPSTREAM_ERROR` | 5xx from GitHub/Vercel | "Transient; retry once." |
| `VALIDATION` | Zod rejected input | Field-level message. |
| `SQL_ERROR` | Postgres raised | Verbatim PG `message` + `hint` + `position`. |
| `BUDGET_EXCEEDED` | Request would exceed caps | "Reduce `paths` to <= 20 or raise max_bytes_per_file." |
| `TIMEOUT` | Internal deadline hit | "Call again with the same args; work may have completed." |

### 0.4 Universal token-optimisation rules

| Rule | Value | Where |
|---|---|---|
| Auto-ignored directories | `node_modules`, `.next`, `.git`, `.vercel`, `dist`, `build`, `out`, `coverage`, `.turbo`, `.cache`, `venv`, `__pycache__`, `target`, `vendor`, `.svelte-kit`, `.nuxt`, `.astro`, `Pods`, `.gradle`, `.terraform`, … (`IGNORED_DIRS`) | tree, search, commit |
| Auto-ignored files | all lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`, `Cargo.lock`, `poetry.lock`, `go.sum`, …), `.DS_Store`, `*.tsbuildinfo`, `next-env.d.ts` | tree, search, read |
| Binary files | never returned as content; listed with size only | read, tree |
| Per-file cap | 100 KB / 1,200 lines, truncated **from the middle** (head 60% + tail 40%) with an explicit `… [N lines omitted] …` marker | read |
| Response cap | 400 KB hard; tools degrade (drop lowest-priority items) rather than error | all |
| No pretty-printing | `JSON.stringify(x)` with no indent — saves 15“25 % of tokens | all |
| Null/empty elision | keys with `null`, `[]`, `""`, `false` defaults are omitted | all |
| Line numbers | included in file reads as `N→content` (cheap, and lets the model cite exact lines) | read |

---

## 1. `scan_repo_structure`

**Purpose.** Get a map of the repo in one call — the first thing the AI should ever do.
**When to call.** At the start of any task; after a large refactor. **Do not** call it repeatedly.

### Input
```ts
z.object({
  path: z.string().default("")
    .describe("Subdirectory to scan, e.g. 'src/app'. Empty = repo root."),
  ref: z.string().optional()
    .describe("Branch, tag or commit SHA. Defaults to the repo's default branch."),
  max_depth: z.number().int().min(1).max(12).default(6)
    .describe("Directory depth. Deeper than 6 is rarely useful."),
  include_sizes: z.boolean().default(false)
    .describe("Include byte sizes. Costs ~15% more tokens; usually unnecessary."),
  filter: z.string().optional()
    .describe("Glob to keep only matching files, e.g. '**/*.ts' or 'supabase/**'."),
})
```

### Implementation
`GET /repos/{owner}/{repo}/git/trees/{ref}?recursive=1` — **one** request returns the whole tree.
If `truncated: true` (>100k entries or >7 MB), fall back to depth-first `GET /contents/{path}` for the top 3 levels and set `warnings`.

### Pruning pipeline (in order)
0. **Never prune `NEVER_IGNORED_DIRS`** — `ai/`, `supabase/`, `prisma/`, `drizzle/`, `migrations/`. The `ai/` workspace is how a *different* assistant discovers what the last one did; pruning it would defeat the convention. These survive every later step, including the rollup in step 5.
1. Drop any entry whose path contains an `IGNORED_DIRS` segment.
2. Drop `IGNORED_FILES` basenames.
3. Drop entries deeper than `max_depth`.
4. Apply `filter` glob if given.
5. If still > `TREE_MAX_ENTRIES` (600): **roll up** the directories with the most children into `{"path":"src/components/ui/","rollup":true,"files":48}` summaries, biggest first, until under budget.
6. Sort: config/manifest files first (`package.json`, `next.config.*`, `tsconfig.json`, `*.sql`, `schema.prisma`), then directories, then files alphabetically.

### Output
```json
{
  "ok": true,
  "repo": "acme/storefront",
  "ref": "main",
  "head_sha": "9f2c1ab4e7d3",
  "default_branch": "main",
  "framework_hints": ["nextjs", "supabase", "tailwind"],
  "notable_files": {
    "package_manager": "pnpm",
    "schema": ["supabase/migrations/0001_init.sql", "supabase/migrations/0002_orders.sql"],
    "config": ["next.config.ts", "tsconfig.json", "vercel.json"],
    "ai_workspace": {
      "handoffs": ["ai/claude/handoff.md", "ai/gemini/handoff.md"],
      "migrations": ["ai/claude/db/20261211T143000_add_orders_currency.sql"]
    }
  },
  "tree": [
    "app/",
    "app/layout.tsx",
    "app/page.tsx",
    "app/(shop)/cart/page.tsx",
    "components/ui/  [rollup: 48 files]",
    "lib/supabase/client.ts",
    "supabase/migrations/0001_init.sql",
    "package.json"
  ],
  "counts": { "files": 214, "shown": 180, "rolled_up": 34, "ignored": 9418 },
  "warnings": []
}
```

`notable_files.ai_workspace` is the hand-off channel. Any assistant that reads another's `handoff.md` can resume work without re-deriving the plan — see `03-…md` §15.

`framework_hints` is cheap and high-value: it is derived from the presence of `next.config.*`, `supabase/`, `prisma/`, `drizzle.config.*`, `tailwind*`, `svelte.config.*`. It saves the model two or three exploratory reads.

**Token budget:** ~900“1,800 tokens for a typical 200-file Next.js app.

---

## 2. `read_files_batch`

**Purpose.** Read up to 20 files in one round trip, so the model can reason about cross-file dependencies without 20 turns.
**When to call.** Immediately after `scan_repo_structure` or `search_code`. Always batch — reading one file at a time is the main thing this server exists to prevent.

### Input
```ts
z.object({
  paths: z.array(z.string()).min(1).max(20)
    .describe("Repo-relative file paths. Batch everything you need in ONE call."),
  ref: z.string().optional()
    .describe("Branch/tag/SHA. Defaults to default branch. Use your preview branch after committing."),
  max_bytes_per_file: z.number().int().min(500).max(200_000).default(100_000)
    .describe("Per-file cap before middle-truncation."),
  line_range: z.record(z.string(), z.tuple([z.number().int(), z.number().int()])).optional()
    .describe("Optional per-path [startLine, endLine], e.g. {'app/page.tsx':[40,120]}. 1-indexed, inclusive."),
  include_line_numbers: z.boolean().default(true)
    .describe("Prefix lines with 'N→'. Keep true so you can cite exact lines."),
})
```

### Implementation
- `Promise.allSettled` over `GET /repos/{o}/{r}/contents/{path}?ref={ref}` with concurrency 8.
- Files > 1 MB return no `content` from the Contents API → fall back to `GET /git/blobs/{sha}` (works to 100 MB) **only** if under `max_bytes_per_file`, else return a stub.
- Decode base64 → UTF-8; detect binary by `BINARY_EXT` **and** by a NUL byte in the first 8 KB.
- Each path passes `assertPathAllowed()` *before* any network call.

### Truncation rule
If a file exceeds the cap: keep the **first 60 %** and **last 40 %** of the allowance, join with
`\n… [%d lines omitted — use line_range to read this region] …\n`.
Head-and-tail beats head-only because imports live at the top and exports/default-exports at the bottom.

### Output
```json
{
  "ok": true,
  "ref": "claude/add-billing",
  "files": [
    {
      "path": "app/api/checkout/route.ts",
      "sha": "4b1e9c2",
      "lines": 142,
      "bytes": 4210,
      "truncated": false,
      "content": "1→import { NextResponse } from 'next/server';\n2→..."
    },
    {
      "path": "public/hero.png",
      "bytes": 482100,
      "skipped": "binary",
      "content": null
    },
    {
      "path": "lib/huge-generated.ts",
      "lines": 9800,
      "bytes": 410000,
      "truncated": true,
      "omitted_lines": 8600,
      "content": "1→export const A = ...\n… [8600 lines omitted — use line_range to read this region] …\n9790→export default A;"
    }
  ],
  "errors": [{ "path": "lib/nope.ts", "error": "NOT_FOUND" }],
  "blocked": [{ "path": ".env.local", "error": "BLOCKED_PATH",
                "message": "Env files are never readable. Ask the user for the variable NAMES you need." }],
  "total_bytes": 486311
}
```

Partial success is the norm: missing and blocked paths go into `errors`/`blocked` and the rest is still returned. Failing the whole call because one path was wrong would waste a turn.

---

## 3. `search_code`

**Purpose.** Find where a symbol, string, route or table name lives, without downloading the repo.
**When to call.** When you know *what* but not *where*. Cheaper than scanning + reading.

### Input
```ts
z.object({
  query: z.string().min(2)
    .describe("Literal text or GitHub code-search syntax, e.g. 'createClient' or 'path:supabase/ RLS'."),
  path_filter: z.string().optional()
    .describe("Restrict to a directory, e.g. 'app/api'."),
  extension: z.string().optional()
    .describe("File extension without the dot, e.g. 'ts', 'sql'."),
  max_results: z.number().int().min(1).max(40).default(15),
  context_lines: z.number().int().min(0).max(5).default(2)
    .describe("Lines of context around each hit."),
})
```

### Implementation
1. Primary: `GET /search/code?q={query}+repo={owner}/{repo}[+path:…][+extension:…]`
   - Header `Accept: application/vnd.github.text-match+json` to get `text_matches` fragments — this is what makes results useful without a second fetch.
   - **Known limits:** GitHub code search only indexes the **default branch**, skips files > 384 KB, and is rate-limited to **10 req/min** for authenticated users.
2. Fallback (triggered by 403/422, an empty result on a non-default `ref`, or a private repo without indexing): fetch the tree, pick candidate files by extension/path, fetch up to 40 of them, and grep locally. Report `"method": "fallback_scan"` so the model knows the result set may be incomplete.

### Output
```json
{
  "ok": true,
  "method": "github_search",
  "query": "createServerClient",
  "total": 6,
  "shown": 6,
  "results": [
    {
      "path": "lib/supabase/server.ts",
      "matches": [
        { "line": 12, "text": "export function createServerClient() {",
          "before": ["import { cookies } from 'next/headers';", ""],
          "after": ["  const store = cookies();", "  return createClient("] }
      ]
    }
  ],
  "note": "GitHub code search indexes the default branch only. For preview-branch state, use read_files_batch."
}
```

That `note` prevents a very common model mistake: searching after committing to a preview branch and seeing stale results.

---

## 4. `create_branch`

**Purpose.** Open a safe workspace. **Always the first write operation.**
**When to call.** Before any `commit_multiple_files`.

### Input
```ts
z.object({
  branch: z.string().min(1).max(200)
    .describe("Branch name or slug. If it has no '<something>/' prefix, '<ai_name>/' is prepended automatically, e.g. 'add-billing' -> 'claude/add-billing'."),
  ai_name: z.string().max(32).optional()
    .describe("Override the detected AI identity for this branch. Normally omit: the server reads clientInfo.name from the MCP handshake."),
  from_ref: z.string().optional()
    .describe("Base branch or SHA. Defaults to DEFAULT_BASE_BRANCH (usually 'main')."),
  if_exists: z.enum(["reuse", "fail", "reset"]).default("reuse")
    .describe("reuse = continue on it (normal); fail = error; reset = force-move it to from_ref (DESTROYS commits on that branch)."),
})
```

### Implementation
```
GET  /repos/{o}/{r}/git/ref/heads/{from_ref}      -> base sha
GET  /repos/{o}/{r}/git/ref/heads/{branch}        -> 404 = new, 200 = exists
POST /repos/{o}/{r}/git/refs  { ref: "refs/heads/<b>", sha: <base> }
  or PATCH /git/refs/heads/{branch} { sha, force: true }   (if_exists:"reset")
```

### Guards
- **Prefix resolution**, in order: (1) `BRANCH_PREFIX` env var if set — one fixed prefix for everyone; (2) `<ai_name>/` where `ai_name` is the `ai_name` argument, else the normalised `clientInfo.name` from the MCP handshake (`claude`, `gemini`, `cursor`, `vscode`, …), else `ai`; (3) if the caller already supplied a name containing `/`, it is respected verbatim and nothing is prepended.
- `assertBranchAllowed(branch)` — refuses `main`, `master`, `production`, `prod`, `develop`, `staging`, `release*`, the repo's actual `default_branch`, plus anything in `PROTECTED_BRANCHES`. Case-insensitive, glob-aware. **The prefix never exempts anything** — `claude/main` is fine, but a bare `main` is refused however it was produced.
- Name sanitation: no `..`, no leading `-`, no spaces, no `~^:?*[\`, no trailing `.lock`, no `//`. Invalid chars → `-`.
- `if_exists:"reset"` additionally requires the branch to already match `BRANCH_PREFIX`.

### Output
```json
{ "ok": true, "branch": "claude/add-billing", "created": true, "ai_name": "claude",
  "workspace": "ai/claude/",
  "from": { "ref": "main", "sha": "9f2c1ab4e7d3f0..." },
  "head_sha": "9f2c1ab4e7d3f0...",
  "compare_url": "https://github.com/acme/storefront/compare/main...claude/add-billing" }
```

---

## 5. `commit_multiple_files`

**Purpose.** Write N files (create / update / delete) as **one atomic Git commit**. The core write tool.
**When to call.** After you have the complete set of edits. Batch them — one commit per logical change, not one per file.

### Input
```ts
z.object({
  branch: z.string().describe("Target branch. MUST NOT be a protected branch."),
  message: z.string().min(3).max(500)
    .describe("Commit message. First line <= 72 chars, imperative mood."),
  files: z.array(z.object({
    path: z.string().describe("Repo-relative path. Parent dirs are created automatically."),
    content: z.string().optional()
      .describe("Full new file content. Omit when operation is 'delete'. This is a FULL REPLACE, not a patch."),
    operation: z.enum(["upsert", "patch", "delete"]).default("upsert"),
    patches: z.array(z.object({ search: z.string().min(1), replace: z.string() })).min(1).max(20).optional()
      .describe("Exact sequential search/replace hunks for operation:'patch'. Fails on 0 or >1 matches."),
    encoding: z.enum(["utf-8", "base64"]).default("utf-8")
      .describe("Use base64 only for binary files."),
    mode: z.enum(["100644", "100755"]).default("100644")
      .describe("100755 for executable scripts."),
  })).min(1).max(60),
  expected_head_sha: z.string().optional()
    .describe("Optimistic lock: if the branch head has moved past this SHA, the commit is refused. Pass the SHA from your last commit/create_branch call."),
})
```

### Implementation — exact Git Data API sequence
Detailed in `05-…md` §2; summary:
```
1. GET   /git/ref/heads/{branch}                     -> headSha  (+ optimistic-lock check)
2. GET   /git/commits/{headSha}                      -> baseTreeSha
3. POST  /git/blobs   { content, encoding }          -> blobSha   (parallel, concurrency 6)
4. POST  /git/trees   { base_tree: baseTreeSha, tree: [...] }
      upsert: { path, mode, type:"blob", sha: blobSha }
      delete: { path, mode, type:"blob", sha: null }
5. POST  /git/commits { message, tree, parents:[headSha] }  -> newCommitSha
6. PATCH /git/refs/heads/{branch} { sha: newCommitSha, force: false }
```
Nothing is visible until step 6. If any step fails, the repo is untouched — that is the atomicity guarantee.

### Guards
- `assertBranchAllowed(branch)` — hard refusal, before step 1.
- `assertPathAllowed(path)` for every file — blocks `.env*`, keys, `node_modules/**`, `.git/**`, lockfiles (unless `operation:"delete"`).
- **Secret scan on content**: regex sweep for AWS keys (`AKIA[0-9A-Z]{16}`), `github_pat_`/`ghp_`, `sk-[A-Za-z0-9]{20,}`, `service_role` JWTs, `-----BEGIN … PRIVATE KEY-----`, `postgres://…:…@`. A hit refuses the **whole commit** with the offending path + line.
- Size: 1 MB/file, 60 files, 8 MB total.

### Output
```json
{
  "ok": true,
  "branch": "claude/add-billing",
  "commit_sha": "a1b2c3d4e5f6a7b8c9d0",
  "short_sha": "a1b2c3d",
  "commit_url": "https://github.com/acme/storefront/commit/a1b2c3d4e5f6",
  "parent_sha": "9f2c1ab4e7d3",
  "files_written": [
    { "path": "app/api/billing/route.ts", "operation": "upsert", "bytes": 2104, "created": true },
    { "path": "lib/stripe.ts", "operation": "upsert", "bytes": 860, "created": true },
    { "path": "lib/old-billing.ts", "operation": "delete" }
  ],
  "next_step": "Call get_preview_deployment with commit_sha='a1b2c3d4e5f6a7b8c9d0' to watch the Vercel build."
}
```

The `next_step` string is deliberate: it chains the workflow without the model having to remember the protocol.

---

## 6. `create_or_merge_pr` & `merge_pr`

**Purpose.** `create_or_merge_pr` (`destructiveHint: false`) opens, updates, or reads a pull request (`action: "create" | "update" | "get"`). Merging is isolated into **`merge_pr`** (`destructiveHint: true`), which is hidden unless `ALLOW_MERGE=true` and **never** calls GitHub `pulls.merge()` from the AI call: instead it runs CI + Vercel `READY` readiness gates and returns a 10-minute HMAC challenge link to `/merge` behind `DASHBOARD_PASSWORD`, where the human confirms the merge with 1 click (verified against `sha: challenge.head_sha`).

### Input
```ts
z.object({
  action: z.enum(["create", "update", "merge", "get"]).default("create"),
  branch: z.string().describe("Head branch (your preview/* branch)."),
  base: z.string().optional().describe("Base branch. Defaults to DEFAULT_BASE_BRANCH."),
  title: z.string().max(200).optional(),
  body: z.string().max(60_000).optional()
    .describe("Markdown. Include: what changed, the preview URL, and any migration SQL in a <details> block."),
  draft: z.boolean().default(false),
  pr_number: z.number().int().optional().describe("Required for update/merge/get when the branch is ambiguous."),
  merge_method: z.enum(["squash", "merge", "rebase"]).default("squash"),
  delete_branch_after_merge: z.boolean().default(true),
})
```

### Guards
- `action:"merge"` requires `ALLOW_MERGE=true`. Otherwise:
  `fail("NOT_CONFIGURED", "Merging is disabled. Set ALLOW_MERGE=true and redeploy, or merge on GitHub.", "Give the user the PR URL and let them merge.")`
- `base` must be a real branch and must not be the **head** branch.
- `create` is idempotent: if a PR already exists for `branch`, it returns it with `"existing": true` instead of erroring.
- On `merge`, re-check mergeability (`mergeable_state`), refuse on `dirty`/`blocked`/`behind` with the reason.

### Output
```json
{
  "ok": true, "action": "create", "existing": false,
  "pr": { "number": 42,
          "url": "https://github.com/acme/storefront/pull/42",
          "state": "open", "draft": false,
          "head": "claude/add-billing", "base": "main",
          "mergeable": true, "mergeable_state": "clean",
          "changed_files": 3, "additions": 118, "deletions": 12 },
  "next_step": "Share this PR URL with the user for review. Do not merge without explicit approval."
}
```

---

## 7. `get_preview_deployment`

**Purpose.** Find and watch the Vercel preview build for a commit, and return its live URL.
**When to call.** Right after `commit_multiple_files`, then again while `BUILDING`.

### Input
```ts
z.object({
  commit_sha: z.string().optional()
    .describe("Commit SHA from commit_multiple_files. Most precise — prefer this."),
  branch: z.string().optional()
    .describe("Branch name. Used only if commit_sha is omitted; returns the newest deployment for the branch."),
  wait_seconds: z.number().int().min(0).max(120).default(45)
    .describe("Server-side wait before returning. 0 = snapshot. The server never exceeds 120s; if still building it returns state=BUILDING and you call again."),
})
```

### Implementation
`GET /v7/deployments?projectId={KODEX_VERCEL_PROJECT_ID}&sha={commit_sha}&limit=5[&teamId=…]`
(or `&branch={branch}` when no SHA). Pick the newest by `created`.
Then poll `GET /v13/deployments/{uid}` every 5 s (exponential 3→5→8→10 s, capped) until a terminal state or the `wait_seconds` budget, whichever comes first. Full strategy and the race conditions in `05-…md` §4.

### Output — building
```json
{ "ok": true, "state": "BUILDING", "deployment_id": "dpl_9xK…",
  "commit_sha": "a1b2c3d4e5f6", "branch": "claude/add-billing",
  "elapsed_seconds": 47, "inspector_url": "https://vercel.com/acme/storefront/9xK…",
  "poll_again_in": 15,
  "next_step": "Call get_preview_deployment again with the same commit_sha." }
```

### Output — ready
```json
{ "ok": true, "state": "READY",
  "deployment_id": "dpl_9xK…",
  "preview_url": "https://storefront-git-claude-add-billing-acme.vercel.app",
  "aliases": ["https://storefront-a1b2c3d-acme.vercel.app"],
  "build_duration_seconds": 71,
  "next_step": "Give the user this preview_url and ask them to confirm it looks right before you open a PR." }
```

### Output — error
```json
{ "ok": true, "state": "ERROR",
  "deployment_id": "dpl_9xK…",
  "error_code": "BUILD_FAILED",
  "error_message": "Command \"next build\" exited with 1",
  "inspector_url": "https://vercel.com/acme/storefront/9xK…",
  "next_step": "Call get_build_logs with deployment_id='dpl_9xK…' to see the compiler output, then fix and re-commit." }
```

### Output — not found yet (the common race)
```json
{ "ok": true, "state": "PENDING_CREATION",
  "message": "No deployment exists for this SHA yet. Vercel usually registers it within 10-20s of the push.",
  "poll_again_in": 15,
  "checklist": ["Is the Vercel project connected to this GitHub repo?",
                "Is 'Automatic deployments from Git' enabled?",
                "Does vercel.json have an ignoreCommand that skipped this branch?"] }
```

---

## 8. `get_build_logs`

**Purpose.** Pull the *actionable* part of a failed Vercel build log — the self-healing input.
**When to call.** Only when `state === "ERROR"`. Never on a healthy build.

### Input
```ts
z.object({
  deployment_id: z.string().describe("From get_preview_deployment."),
  mode: z.enum(["errors", "tail", "full"]).default("errors")
    .describe("errors = ranked error extraction (default, cheapest); tail = last N raw lines; full = everything (expensive, usually unnecessary)."),
  max_lines: z.number().int().min(10).max(300).default(60),
})
```

### Implementation
`GET /v3/deployments/{id}/events?builds=1&limit=-1&direction=backward[&teamId=…]`
Event objects carry `{ created, type, payload: { text, deploymentId, … } }`, where `type ∈ {command, stdout, stderr, exit, fatal, delimiter, deployment-state, …}`.

**`mode:"errors"` extraction pipeline** (full detail in `05-…md` §5):
1. Keep `type ∈ {stderr, fatal, exit}` plus any `stdout` matching error signatures.
2. Signature patterns, in priority order:
   `/^\s*(Type)?[Ee]rror:/`, `/\bTS\d{4}\b/`, `/error TS\d+/`, `/Module not found/`, `/Cannot find (module|name)/`, `/SyntaxError|ReferenceError|TypeError/`, `/Failed to compile/`, `/ELIFECYCLE|npm ERR!|ERR_PNPM/`, `/^\s*at .*\(.*:\d+:\d+\)/` (stack frames, kept only adjacent to a matched error), `/exited with \d+/`.
3. Strip ANSI escapes. Collapse runs of identical lines into `… (×N)`.
4. Keep 3 lines of context before / 6 after each primary match.
5. Deduplicate repeated webpack/turbopack blocks (the same TS error is often printed 3×).
6. Truncate each line to 400 chars; cap at `max_lines`.
7. **Redact** before returning (build logs echo env var *names* and sometimes values).

### Output
```json
{
  "ok": true,
  "deployment_id": "dpl_9xK…",
  "state": "ERROR",
  "mode": "errors",
  "summary": "TypeScript compilation failed: 2 errors in 1 file.",
  "primary_error": {
    "file": "app/api/billing/route.ts",
    "line": 23, "column": 11,
    "code": "TS2345",
    "message": "Argument of type 'string' is not assignable to parameter of type 'number'."
  },
  "errors": [
    { "file": "app/api/billing/route.ts", "line": 23, "code": "TS2345",
      "message": "Argument of type 'string' is not assignable to parameter of type 'number'." },
    { "file": "app/api/billing/route.ts", "line": 31, "code": "TS2554",
      "message": "Expected 2 arguments, but got 1." }
  ],
  "log_excerpt": [
    "Failed to compile.",
    "./app/api/billing/route.ts:23:11",
    "Type error: Argument of type 'string' is not assignable to parameter of type 'number'.",
    "  21 | const amount = body.amount;",
    "> 23 |   await charge(amount);",
    "     |           ^",
    "Error: Command \"next build\" exited with 1"
  ],
  "lines_total": 1840, "lines_returned": 41,
  "next_step": "Call read_files_batch on app/api/billing/route.ts, fix both errors, then commit_multiple_files to the same branch."
}
```

The structured `primary_error` is the payoff: the model usually needs only `file` + `line` + `message` and can skip reading `log_excerpt` entirely.

---

## 9. `inspect_db_schema`

**Purpose.** Return a compact picture of the database the app actually uses.
**When to call.** Before writing any SQL. Once per task.

### Input
```ts
z.object({
  session_id: z.string().optional()
    .describe("Sandbox session id. Omit on the first call; the server returns one to reuse for all later DB calls."),
  tables: z.array(z.string()).max(30).optional()
    .describe("Only these tables. Omit for all. Use this on large schemas to save tokens."),
  include: z.array(z.enum(["columns","indexes","constraints","policies","functions","triggers","enums","row_counts"]))
    .default(["columns","constraints","enums"])
    .describe("What to include. 'policies' matters for Supabase RLS; 'row_counts' only works in Mode B."),
  schema: z.string().default("public"),
})
```

### Implementation
1. Resolve mode (A = PGlite, B = `STAGING_DB_URL`) — see `04-…md`.
2. Mode A: bootstrap from the repo (migrations / `schema.sql` / Prisma) + replay the session ledger.
3. Introspect via `information_schema` + `pg_catalog` (`pg_indexes`, `pg_constraint`, `pg_policies`, `pg_enum`, `pg_proc`).
4. Render as **compact DDL-ish text**, not nested JSON — roughly 40 % fewer tokens for the same information.

### Output
```json
{
  "ok": true,
  "mode": "embedded_pglite",
  "session_id": "s_8fj2k",
  "source": "supabase/migrations/*.sql (3 files) + 2 session statements",
  "schema": "public",
  "tables": [
    {
      "name": "orders",
      "columns": "id uuid PK default gen_random_uuid() | user_id uuid NOT NULL FK->auth.users.id ON DELETE CASCADE | amount_cents int NOT NULL CHECK (amount_cents > 0) | status order_status NOT NULL default 'pending' | created_at timestamptz NOT NULL default now()",
      "indexes": ["orders_pkey (id) UNIQUE", "idx_orders_user_id (user_id)"],
      "rls": true,
      "policies": ["orders_select_own: SELECT TO authenticated USING (auth.uid() = user_id)"]
    }
  ],
  "enums": { "order_status": ["pending","paid","refunded","failed"] },
  "functions": ["handle_updated_at() RETURNS trigger"],
  "warnings": ["Table 'audit_log' has RLS disabled — Supabase will flag this in the linter."],
  "next_step": "Use test_sql_query with session_id='s_8fj2k' to try DDL safely."
}
```

**Token budget:** ~400“1,200 tokens for a 15-table schema. (A naive `information_schema` dump of the same schema is 6“10k.)

---

## 10. `test_sql_query`

**Purpose.** Execute SQL against a throwaway sandbox and get the real Postgres answer — error, plan, or rows.
**When to call.** For every DDL/DML statement *before* it ends up in a migration. Iterate freely; nothing here touches production.

### Input
```ts
z.object({
  sql: z.string().min(1).max(50_000)
    .describe("One or more statements, semicolon-separated. DDL is recorded in the session ledger for generate_migration_file."),
  session_id: z.string().optional()
    .describe("Reuse the id from inspect_db_schema so earlier statements still apply."),
  record: z.boolean().default(true)
    .describe("true = append DDL to the migration ledger (default). false = scratch query, e.g. a SELECT to check data."),
  rollback: z.boolean().default(false)
    .describe("Run inside a transaction and ROLLBACK. Useful to validate a destructive statement without keeping it. ALWAYS true for Mode B unless you mean it."),
  explain: z.boolean().default(false)
    .describe("Prefix SELECTs with EXPLAIN (ANALYZE, BUFFERS) to check index usage."),
  max_rows: z.number().int().min(1).max(50).default(20),
})
```

### Execution semantics

| | Mode A (PGlite) | Mode B (`STAGING_DB_URL`) |
|---|---|---|
| Isolation | fresh in-memory DB per invocation, rebuilt by replaying the ledger | one real connection to the staging DB |
| `rollback:false` | statement is appended to the ledger (durable) | **committed to the staging DB** |
| `rollback:true` | runs, result returned, ledger not appended | `BEGIN … ROLLBACK` |
| Default for destructive statements | allowed (sandbox is disposable) | **forced `rollback:true`** unless `record:false` is explicitly paired with an acknowledgement |
| Timeout | `statement_timeout = 10s` | `statement_timeout = 10s`, `idle_in_transaction_session_timeout = 15s` |

### Guards (`guards/sql.ts`)
- Always refused, both modes: `DROP DATABASE`, `DROP SCHEMA public CASCADE`, `ALTER SYSTEM`, `CREATE EXTENSION` of anything not in an allow-list, `COPY … FROM PROGRAM`, `pg_read_file`, `pg_ls_dir`, `dblink`, `GRANT … TO PUBLIC` on `auth.*`.
- Mode B only: `DROP TABLE`/`TRUNCATE`/`DELETE` without a `WHERE` are forced into `rollback:true` and the response says so.
- Statement splitting is **dollar-quote aware** (`$$ … $$`, `$tag$ … $tag$`) so `CREATE FUNCTION` bodies are not split on their internal semicolons. This is a real bug in most naive SQL splitters and it will bite on any Supabase trigger function.

### Output — success
```json
{
  "ok": true, "session_id": "s_8fj2k", "mode": "embedded_pglite",
  "statements": [
    { "sql": "ALTER TABLE orders ADD COLUMN currency text NOT NULL DEFAULT 'usd'",
      "status": "ok", "kind": "ddl", "duration_ms": 4, "recorded": true },
    { "sql": "SELECT id, currency FROM orders LIMIT 20",
      "status": "ok", "kind": "query", "duration_ms": 1,
      "fields": ["id","currency"], "rows": [], "row_count": 0, "recorded": false }
  ],
  "ledger_size": 3,
  "next_step": "When the schema is right, call generate_migration_file with session_id='s_8fj2k'."
}
```

### Output — SQL error (the useful case)
```json
{
  "ok": true, "session_id": "s_8fj2k", "mode": "embedded_pglite",
  "statements": [
    { "sql": "ALTER TABLE order ADD COLUMN currency text", "status": "error",
      "error": {
        "code": "42601",
        "message": "syntax error at or near \"order\"",
        "position": 14,
        "hint": "\"order\" is a reserved keyword. Quote it as \"order\", or you may have meant the existing table \"orders\"."
      }
    }
  ],
  "aborted_after": 0,
  "ledger_size": 2,
  "next_step": "Fix the statement and call test_sql_query again. Nothing was recorded."
}
```

The `hint` is partly synthesised: we map common SQLSTATEs (`42601` syntax, `42P01` undefined table, `42703` undefined column, `23505` unique violation, `23503` FK violation, `42P07` duplicate table) to a short, actionable sentence, and for `42P01`/`42703` we add the **closest matching real identifier** by Levenshtein distance. That single feature kills most of the model's SQL retry loops.

`ok:true` with a nested `status:"error"` is deliberate — the *tool* succeeded; the SQL did not. Marking the whole call `isError` would make some clients hide the detail.

---

## 11. `generate_migration_file`

**Purpose.** Turn the session's recorded DDL into one clean, ordered, idempotent `migration.sql`.
**When to call.** Once, after the schema is proven in the sandbox and before/with the final commit.

### Input
```ts
z.object({
  session_id: z.string().describe("The sandbox session whose ledger becomes the migration."),
  name: z.string().min(2).max(60)
    .describe("Short slug, e.g. 'add_orders_currency'. Becomes <timestamp>_<name>.sql."),
  idempotent: z.boolean().default(true)
    .describe("Rewrite statements with IF NOT EXISTS / DROP ... IF EXISTS guards so re-running is safe."),
  include_rollback: z.boolean().default(true)
    .describe("Append a commented -- ROLLBACK section with the inverse statements."),
  ai_name: z.string().max(32).optional()
    .describe("Override the detected AI identity. Normally omit."),
  commit_to_branch: z.string().optional()
    .describe("If set, also commit the file to this branch (must not be a protected branch)."),
  path: z.string().optional()
    .describe("Override the output path entirely. Default: ai/<ai_name>/db/<ts>_<slug>.sql, plus MIGRATIONS_DIR if that env var is explicitly set."),
})
```

### Compilation pipeline
Full rules in `04-…md` §5. In short:
1. Pull ledger statements in order; drop `record:false` entries and anything rolled back.
2. **Normalise** — strip comments, collapse whitespace, uppercase keywords at statement head.
3. **Coalesce** — N `ALTER TABLE x ADD COLUMN` on the same table merge into one `ALTER TABLE x ADD COLUMN a …, ADD COLUMN b …`; an `ADD COLUMN` later dropped in the same session cancels out.
4. **Reorder** into dependency-safe phases: `CREATE EXTENSION` → `CREATE TYPE/ENUM` → `CREATE TABLE` → `ALTER TABLE ADD COLUMN` → constraints/FKs → indexes → functions → triggers → `ALTER TABLE … ENABLE ROW LEVEL SECURITY` → policies → `GRANT` → data backfills (`INSERT`/`UPDATE`).
5. **Idempotency rewrite** (when `idempotent:true`):
   | Original | Rewritten |
   |---|---|
   | `CREATE TABLE x` | `CREATE TABLE IF NOT EXISTS x` |
   | `ALTER TABLE x ADD COLUMN c …` | `ALTER TABLE x ADD COLUMN IF NOT EXISTS c …` |
   | `CREATE INDEX i` | `CREATE INDEX IF NOT EXISTS i` |
   | `CREATE TYPE t AS ENUM (…)` | `DO $$ BEGIN CREATE TYPE t AS ENUM (…); EXCEPTION WHEN duplicate_object THEN NULL; END $$;` |
   | `CREATE POLICY p ON x …` | `DROP POLICY IF EXISTS p ON x;` + `CREATE POLICY p ON x …` |
   | `CREATE FUNCTION f` | `CREATE OR REPLACE FUNCTION f` |
   | `CREATE TRIGGER t` | `DROP TRIGGER IF EXISTS t ON x;` + `CREATE TRIGGER t …` |
   | `ALTER TABLE x ADD CONSTRAINT c` | wrapped in a `DO $$ … EXCEPTION WHEN duplicate_object` block |
6. **Wrap** in `BEGIN; … COMMIT;` — except statements that cannot run in a transaction (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE … ADD VALUE` on older PG), which are emitted *after* `COMMIT;` with a comment explaining why.
7. **Verify**: run the generated file against a *fresh* sandbox seeded with the original baseline, then **run it a second time** on the same DB. If pass #2 errors, idempotency is broken → return `verified:false` with the failing statement rather than quietly shipping it.
8. **Header** with provenance.

### Output
```json
{
  "ok": true,
  "filename": "20261211T143000_add_orders_currency.sql",
  "path": "ai/claude/db/20261211T143000_add_orders_currency.sql",
  "also_written": ["supabase/migrations/20261211T143000_add_orders_currency.sql"],
  "ai_name": "claude",
  "statement_count": 4,
  "bytes": 1180,
  "idempotent": true,
  "verified": true,
  "verification": { "fresh_apply": "ok", "second_apply": "ok (no-op)" },
  "committed": { "branch": "claude/add-billing", "commit_sha": "b2c3d4e" },
  "sql": "-- Kodex MCP migration\n-- generated: 2026-12-11T14:30:00Z\n-- session:   s_8fj2k\n-- verified:  applied twice against a fresh sandbox, idempotent\n--\n-- HOW TO APPLY: open Supabase -> SQL Editor -> paste -> Run.\n\nBEGIN;\n\nALTER TABLE public.orders\n  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'usd';\n\nCREATE INDEX IF NOT EXISTS idx_orders_currency\n  ON public.orders (currency);\n\nDROP POLICY IF EXISTS orders_select_own ON public.orders;\nCREATE POLICY orders_select_own ON public.orders\n  FOR SELECT TO authenticated\n  USING (auth.uid() = user_id);\n\nCOMMIT;\n\n-- ─── ROLLBACK (commented; run manually if needed) ───\n-- BEGIN;\n-- DROP INDEX IF EXISTS idx_orders_currency;\n-- ALTER TABLE public.orders DROP COLUMN IF EXISTS currency;\n-- COMMIT;\n",
  "warnings": ["NOT NULL DEFAULT on a large table rewrites it on PG < 11. Your target is PG 15+, so this is a fast metadata-only change."],
  "next_step": "Include this file in your commit, then tell the user to run it in the Supabase SQL Editor AFTER merging the PR."
}
```

---

## 12. `get_setup_status`

**Purpose.** Let the model discover its own configuration and operating limits, so it stops guessing.
**When to call.** Once at the start of a session, or whenever a tool returns `NOT_CONFIGURED`.

### Input
```ts
z.object({
  deep: z.boolean().default(false)
    .describe("true = also make live API calls to validate tokens (slower, ~2s)."),
})
```

### Output
```json
{
  "ok": true,
  "server": { "name": "kodex-mcp", "version": "1.0.0" },
  "repo": { "full_name": "acme/storefront", "default_branch": "main",
            "permissions": { "contents": "write", "pull_requests": "write" } },
  "vercel": { "configured": true, "project_id": "prj_abc", "team": "acme" },
  "db": { "mode": "embedded_pglite", "bootstrap_source": "supabase/migrations/*.sql",
          "staging_configured": false },
  "ai": { "name": "claude", "source": "clientInfo.name",
          "workspace": "ai/claude/",
          "handoff": "ai/claude/handoff.md",
          "migrations_dir": "ai/claude/db/" },
  "policy": {
    "protected_branches": ["main","master","production","prod","develop","staging","release/*"],
    "branch_prefix": "claude/  (derived from the AI identity; BRANCH_PREFIX is unset)",
    "merge_enabled": false,
    "blocked_path_patterns": [".env*", "*.pem", "*.key", "id_rsa", "credentials.json"],
    "max_self_heal_attempts": 3
  },
  "limits": { "files_per_read": 20, "files_per_commit": 60, "max_bytes_per_file": 100000,
              "max_poll_seconds": 120 },
  "warnings": []
}
```

Advertising `policy` explicitly is a token saver and a safety feature: the model learns the rules once instead of discovering each one via a refused call.

---

## 13. Tool-call flow cheatsheet (also shipped as `instructions` on the server)

```
                       ┌─ get_setup_status (once, optional)
                       │
  ORIENT        scan_repo_structure ──→ search_code ──→ read_files_batch
                       │
  DB (optional) inspect_db_schema ──→ test_sql_query ×N ──→ generate_migration_file
                       │
  WRITE         create_branch ──→ commit_multiple_files
                       │
  VERIFY        get_preview_deployment ──┬── READY ──→ hand URL to human
                       –²                 │
                       │                 └── ERROR ──→ get_build_logs ──→ read_files_batch
                       └──────────────────────────────── commit_multiple_files →──┘
                                                          (max 3 automatic attempts)
  HANDOFF       commit_multiple_files(ai/<ai_name>/handoff.md)   ← rewrite in place (read via read_ai_handoffs)
                       │
  SHIP          create_or_merge_pr(create) ──→ (optional) merge_pr ──→ human clicks /merge (DASHBOARD_PASSWORD)
                                                                      ──→ human runs migration.sql in Supabase
```

---

## 14. The `ai/<ai_name>/` workspace convention

Several assistants work on the same repository. Without a convention they each invent their own note-taking scheme and the repo fills with `NOTES.md`, `PLAN-v2.md`, `claude-session-2026-12-11.md`. The convention is deliberately minimal — **two things per assistant, and nothing else**:

```
ai/
├── claude/
│   ├── handoff.md                                  ← ONE rolling file, rewritten in place
│   └── db/
│       └── 20261211T143000_add_orders_currency.sql
├── gemini/
│   ├── handoff.md
│   └── db/20261210T090000_add_auth_triggers.sql
└── cursor/
    └── handoff.md
```

### 14.1 Identity resolution

`lib/mcp/identity.ts` resolves the slug once per request, in this order:

1. an explicit `ai_name` argument on `create_branch` / `generate_migration_file`;
2. `AI_NAME_OVERRIDE` env var;
3. `clientInfo.name` from the MCP `initialize` handshake, normalised;
4. `"ai"`.

Normalisation: lowercase → strip a leading `@scope/` → drop `-mcp`, `mcp-`, `-client`, `-cli`, `-desktop`, `-code`, `-extension` affixes → non-alphanumerics to `-` → collapse → trim to 24 chars. Known aliases are mapped explicitly so the common clients land on clean names:

| `clientInfo.name` seen in the wild | slug |
|---|---|
| `claude-ai`, `Claude`, `claude-desktop`, `claude-code` | `claude` |
| `gemini-cli`, `Gemini CLI` | `gemini` |
| `Cursor`, `cursor-vscode` | `cursor` |
| `Visual Studio Code`, `vscode-mcp` | `vscode` |
| `Windsurf`, `Zed`, `Cline` | `windsurf`, `zed`, `cline` |
| `mcp-inspector` | `inspector` |
| anything unrecognised/empty | `ai` |

### 14.2 `handoff.md` — one file, rewritten, capped

The server `instructions` tell the model:

> Keep exactly one file at `ai/<your_name>/handoff.md`. **Rewrite it in place** each time — never append, never create a second log, never date-stamp a new file. Keep it under 150 lines. It must contain: Objective · Decisions · Files changed · Preview URL · Next steps · Open questions. Write it so a *different* AI with no memory of this session can continue the work.

Suggested shape (also the template `commit_multiple_files` suggests when the file is absent):

```markdown
# Handoff — claude
_updated 2026-12-11T14:30Z · branch `claude/add-billing` · PR #42_

## Objective
Add Stripe checkout to the storefront, behind a feature flag.

## Decisions
- Stripe Checkout Session (hosted) over Payment Intents — no PCI surface.
- `orders.currency` added rather than a separate table; see migration below.

## Files changed
- `app/api/billing/route.ts` (new) — creates the session
- `lib/stripe.ts` (new) — client, lazily constructed
- `ai/claude/db/20261211T143000_add_orders_currency.sql` — schema

## Preview
https://storefront-git-claude-add-billing-acme.vercel.app — green, 2 builds

## Next steps
1. Webhook handler for `checkout.session.completed` (not started)
2. Human must run the migration in Supabase AFTER merging

## Open questions
- Which currencies beyond USD? Defaulted to `usd`.
```

**Enforcement.** `commit_multiple_files` applies a soft guard: a write to `ai/<other_ai>/**` returns a warning (not a refusal — reading and occasionally correcting a peer's handoff is legitimate), and a write that would create a *second* `.md` under `ai/<ai_name>/` returns:

```json
{ "warnings": ["ai/claude/NOTES.md is a second note file. The convention is ONE rolling ai/claude/handoff.md. Fold this content into handoff.md instead."] }
```

`ai/<ai_name>/db/` is exempt — migrations are immutable, timestamped, and intentionally plural.

---

## 15. Schema token budget (asserted by a test)

`tests/schema-budget.test.ts` serialises all 19 registered tools in `ALL_TOOLS` and fails the build if the combined schema exceeds **4,500** tokens (approximated at 4 chars/token). Additional Phase 1–3 tools (`read_ai_handoffs`, `get_ci_checks`, `inspect_preview_url`, `get_runtime_logs`, `merge_pr`) are dynamically filtered by `getActiveTools(config)` so unused integrations consume zero tokens.
