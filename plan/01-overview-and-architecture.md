# 01 — Overview & Architecture

**Project:** `kodex-mcp` — Kodex MCP
**Tagline:** One self-hosted MCP endpoint that closes the loop: read repo → change code → test SQL → preview deploy → self-heal → ship.
**License:** MIT · **Hosting target:** Vercel Hobby (free) · **Mode:** single-user, single-tenant

---

## 1. Problem statement

A developer using Claude, Cursor, Gemini CLI, or any Streamable-HTTP MCP client today has to:

| Pain | Today |
|---|---|
| Read a repo | Official GitHub MCP exposes 80“100+ tools; the tool list alone eats 15“40k tokens before a single file is read. One file per call. |
| Commit changes | AI writes a diff into chat; the human copies it, saves it, `git add/commit/push` by hand. |
| See the result | Human opens Vercel, waits, copies the preview URL back into chat. |
| Fix a failed build | Human copies build logs out of the Vercel dashboard and pastes them back into chat. |
| Change the DB | AI guesses SQL; the human runs it against **production** Supabase and finds out it was wrong. |

Five context switches per iteration, and the riskiest step (DB migration) has no safety net.

**Kodex MCP collapses that into one endpoint and up to 19 tools (<4.5k tokens of tool schema).** The AI drives the whole loop; the human reviews a live preview URL, a 1-click `/merge` approval link (when enabled), and a single `migration.sql` at the end.

### 1.1 Non-goals (keep the scope honest)

- ❌ Not multi-tenant SaaS. One deployment = one owner = one set of tokens. No user table, no multi-user IdP, no billing (the built-in stateless OAuth 2.0 server is single-owner only, backed by `DASHBOARD_PASSWORD` + `MCP_AUTH_SECRET`).
- ❌ Not a replacement for the official GitHub MCP. No issues, projects, gists, actions dispatch, releases, code scanning.
- ❌ Never writes to production Supabase. It **generates** `migration.sql`; the human runs it.
- ❌ Never merges to `main` without an explicit, separately-authorised tool call.
- ❌ No long-lived in-memory server state (see §4 — Vercel is stateless).

### 1.2 Alternative repo names (if `kodex-mcp` is taken)

1. `kodex-mcp` ← **working name, use this**
2. `shipdeck-mcp` — "the deck you ship from"
3. `loopback-mcp` — the self-healing build loop
4. `forgeloop-mcp` — if the above are taken on npm/GitHub

---

## 2. System architecture

### 2.1 ASCII overview

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  AI CLIENT  (Claude Desktop / claude.ai connector / Claude Code / Cursor /    │
│              Gemini CLI / VS Code / any Streamable-HTTP MCP client)           │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │  HTTPS POST  (MCP 2026-07-28, Streamable HTTP)
                                │  Authorization: Bearer <MCP_AUTH_SECRET>
                                ↓
╔══════════════════════════════════════════════════════════════════════════════╗
║        YOUR VERCEL DEPLOYMENT  —  https://<you>-kodex.vercel.app           ║
║                                                                              ║
║  ┌────────────────────────┐        ┌──────────────────────────────────────┐  ║
║  │  /  (Setup Dashboard)  │        │  /api/mcp   route.ts                 │  ║
║  │  React Server Component│        │  withMcpAuth( createMcpHandler(…) )  │  ║
║  │  • health checks       │        │  runtime = "nodejs"                  │  ║
║  │  • copy-paste configs  │        │  maxDuration = 300                   │  ║
║  └────────────────────────┘        └───────────────┬──────────────────────┘  ║
║                                                     │                        ║
║                    ┌────────────────────────────────┼─────────────────────┐  ║
║                    ↓                 ↓              ↓                     ↓  ║
║          ┌──────────────┐  ┌──────────────┐  ┌──────────────┐  ┌───────────┐ ║
║          │ lib/github/  │  │ lib/vercel/  │  │  lib/db/     │  │ lib/guard/│ ║
║          │ • tree scan  │  │ • find depl. │  │ • PGlite     │  │ • branch  │ ║
║          │ • batch read │  │ • poll state │  │ • pg driver  │  │ • secrets │ ║
║          │ • git-data   │  │ • build logs │  │ • migration  │  │ • redact  │ ║
║          │   commit     │  │              │  │   compiler   │  │ • rate    │ ║
║          └──────┬───────┘  └──────┬───────┘  └──────┬───────┘  └───────────┘ ║
╚═════════════════│═════════════════│═════════════════│════════════════════════╝
                  │                 │                 │
                  ↓                 ↓                 ├─── Mode A ──────────────┐
      ┌───────────────────┐  ┌──────────────┐         │                         │
      │   GitHub REST +   │  │  Vercel REST │         │   @electric-sql/pglite  │
      │   Git Data API    │  │  API v7/v13  │         │   (WASM Postgres, in    │
      │ api.github.com    │  │ api.vercel.  │         │    the function, /tmp)  │
      │                   │  │ com          │         └─────────────────────────┘
      │ • GET  /git/trees │  │ • /v7/deploy │         │
      │ • GET  /contents  │  │   ments?sha= │         ├─── Mode B (optional) ───┐
      │ • POST /git/blobs │  │ • /v13/deplo │         │                         │
      │ • POST /git/trees │  │   yments/:id │         │   STAGING_DB_URL        │
      │ • POST /git/commits│ │ • /v3/…/     │         │   (2nd free Supabase /  │
      │ • PATCH /git/refs │  │   events     │         │    Neon branch) via     │
      │ • POST /pulls     │  │              │         │    `postgres` driver    │
      └─────────┬─────────┘  └──────┬───────┘         └─────────────────────────┘
                │                   │
                │  push to          │  reads build
                │  preview/* branch │  status + logs
                ↓                   │
      ┌───────────────────────────┐ │
      │  YOUR APP REPO on GitHub  │─┘   (Vercel's own Git integration auto-builds
      │  (the project being built)│      every push to any branch → preview URL)
      └───────────────────────────┘
```

### 2.2 Mermaid — component view

```mermaid
flowchart TB
    subgraph Client["AI Client"]
        A["Claude / Cursor / Gemini CLI"]
    end

    subgraph Vercel["Your Vercel Hobby deployment — kodex-mcp"]
        D["/  Setup Dashboard"]
        H["/api/health"]
        M["/api/mcp — Streamable HTTP MCP"]
        GH["lib/github"]
        VC["lib/vercel"]
        DB["lib/db"]
        GD["lib/guards"]
    end

    subgraph External["External services"]
        GHAPI["GitHub REST + Git Data API"]
        VCAPI["Vercel REST API"]
        REPO["Your app repo"]
        PRJ["Your app's Vercel project"]
        STG[("STAGING_DB_URL — optional")]
    end

    subgraph Embedded["In-function sandbox"]
        PG[("PGlite WASM Postgres")]
    end

    A -- "Bearer MCP_AUTH_SECRET" --> M
    M --> GD
    GD --> GH & VC & DB
    GH --> GHAPI --> REPO
    REPO -. "Vercel Git integration builds on push" .-> PRJ
    VC --> VCAPI --> PRJ
    DB --> PG
    DB -. "Mode B" .-> STG
    D --> H --> GHAPI & VCAPI
```

### 2.3 Sequence — the full loop, including self-healing

```mermaid
sequenceDiagram
    autonumber
    participant AI as AI Client
    participant MCP as kodex-mcp
    participant GH as GitHub
    participant VC as Vercel
    participant PG as PGlite sandbox

    AI->>MCP: scan_repo_structure()
    MCP->>GH: GET /git/trees/HEAD?recursive=1
    MCP-->>AI: pruned tree (~1.5k tokens)

    AI->>MCP: read_files_batch([4 paths])
    MCP->>GH: 4x GET /contents (parallel)
    MCP-->>AI: 4 files, truncated + line-numbered

    Note over AI,PG: optional DB track
    AI->>MCP: inspect_db_schema()
    MCP->>PG: bootstrap from supabase/migrations/*
    MCP-->>AI: compact schema digest
    AI->>MCP: test_sql_query("ALTER TABLE …")
    MCP->>PG: replay ledger + run stmt
    MCP-->>AI: ok / pg error with hint
    AI->>MCP: generate_migration_file()
    MCP-->>AI: idempotent migration.sql

    AI->>MCP: create_branch("claude/add-billing")
    AI->>MCP: commit_multiple_files([...5 files, migration.sql])
    MCP->>GH: blobs → tree → commit → updateRef (atomic)
    MCP-->>AI: {sha: "a1b2c3d"}

    GH-->>VC: webhook → build starts

    loop poll, capped budget
        AI->>MCP: get_preview_deployment(sha)
        MCP->>VC: GET /v7/deployments?sha=a1b2c3d
        MCP-->>AI: {state: "BUILDING"}
    end

    alt build ERROR
        MCP-->>AI: {state: "ERROR"}
        AI->>MCP: get_build_logs(deploymentId)
        MCP->>VC: GET /v3/deployments/{id}/events?builds=1
        MCP-->>AI: last 60 error lines, deduped, redacted
        AI->>MCP: commit_multiple_files([fixed file])
        Note over AI,VC: loop repeats (bounded: max 3 self-heal attempts)
    else build READY
        MCP-->>AI: {url: "https://…-git-claude-add-billing.vercel.app"}
        AI-->>AI: hand preview URL to human
    end

    Note over AI,GH: human eyeballs preview, approves
    AI->>MCP: create_or_merge_pr(action:"create")
    AI->>MCP: merge_pr() → CI & Vercel gates → mint 10m /merge HMAC link
    Note over AI: human opens /merge?challenge=… (DASHBOARD_PASSWORD) & clicks Approve & Merge PR
    Note over AI: human runs migration.sql in Supabase SQL Editor
```

---

## 3. End-to-end user workflow

### Phase 0 — Deploy (≈3 minutes, once)

1. User clicks **Deploy with Vercel** on the `kodex-mcp` README (see `07-…md` §4 for the exact URL).
2. Vercel forks the repo into the user's GitHub account and prompts for env vars inline.
3. User pastes:
   - `DASHBOARD_PASSWORD` — password (≥ 8 chars) to lock/unlock the `/` web console
   - `MCP_AUTH_SECRET` — generated with `openssl rand -hex 32`, strictly for `/api/mcp`
   - `GITHUB_TOKEN` — GitHub PAT with push/PR access to your repositories
   - *(optional, independent)* `KODEX_VERCEL_TOKEN` — auto-matches linked Vercel projects across your repositories (if omitted, Vercel tools are hidden from `tools/list`)
   - *(optional)* `GITHUB_REPO` (default fallback), `KODEX_VERCEL_PROJECT_ID` (fallback), `STAGING_DB_URL`, `KODEX_VERCEL_TEAM_ID`, `PROTECTED_BRANCHES`
4. Deploy finishes → `https://<name>.vercel.app` serves the dashboard.

### Phase 1 — Verify (≈30 seconds)

5. User opens `/` and unlocks the dashboard with `DASHBOARD_PASSWORD` (fail-closed if unset). The dashboard runs live checks and shows a row per dependency:
   `✅ MCP auth secret set (64 chars)` · `✅ GitHub token valid — can write to acme/storefront` · `✅ Vercel token valid — project prj_abc` · `✅ DB mode: Embedded PGlite` .
6. Any ❌ row links to the exact fix (missing scope, wrong project id, …).

### Phase 2 — Connect (≈1 minute)

7. Dashboard shows a tabbed, copy-to-clipboard config block per client. Example for Claude Code:
   ```bash
   claude mcp add --transport http kodex https://<name>.vercel.app/api/mcp \
     --header "Authorization: Bearer <MCP_AUTH_SECRET>"
   ```
8. Client reconnects → `tools/list` dynamically exposes only tools for connected integrations (up to 19 tools when GitHub + Vercel + DB + `ALLOW_MERGE=true` are all active; 18 by default).

### Phase 3 — Build (the loop)

9. **Orient.** `scan_repo_structure` → `search_code` → `read_files_batch`.
10. **DB (if needed).** `inspect_db_schema` → `test_sql_query` ×N against the sandbox → `generate_migration_file`.
11. **Branch.** `create_branch` from `main` → `<ai_name>/<slug>` (e.g. `claude/add-billing`, `gemini/fix-auth`). The AI's identity comes from `clientInfo.name` on the MCP `initialize` handshake, so two assistants never collide on one branch. Guard rails refuse protected names.
12. **Commit.** `commit_multiple_files` writes every changed file **in one Git commit** (`upsert`, surgical `patch` search/replace hunks, or `delete`; atomic — the repo is never in a half-applied state).
13. **Preview & Verify.** `get_preview_deployment` polls until `READY` or `ERROR`; `inspect_preview_url` checks live SSR routes; `get_ci_checks` inspects GitHub Actions/checks; `get_runtime_logs` captures serverless 500s.
14. **Self-heal.** On `ERROR`: `get_build_logs` → AI reads the real compiler error → commits a fix → back to 13. Hard-capped at 3 automatic attempts, then it stops and reports.
15. **Review.** On `READY` the AI hands the human a live preview URL. Human clicks it. Real app, real data (Mode B) or empty DB (Mode A).

### Phase 4 — Ship

16. **Hand off.** The AI rewrites `ai/<ai_name>/handoff.md` in place — one rolling file, ≤ 150 lines — so a *different* assistant can call `read_ai_handoffs` and pick the work up cold.
17. `create_or_merge_pr({action:"create"})` → PR opened against `main`, body auto-filled with the change summary, preview URL, and the migration SQL in a collapsed `<details>` block.
18. Human reviews on GitHub. If `ALLOW_MERGE=true`, the AI can call `merge_pr` (`destructiveHint: true`), which verifies CI + Vercel `READY` gates and returns a 10-minute HMAC link to `/merge` behind `DASHBOARD_PASSWORD` for 1-click human confirmation.
19. Human opens Supabase → SQL Editor → pastes `supabase/migrations/<ts>_<slug>.sql` → Run. Production DB is updated **by the human, deliberately**, with SQL that has already been proven to execute cleanly in the sandbox.

---

## 4. Vercel serverless constraints and how the design absorbs them

| # | Constraint (Hobby plan) | Why it breaks naive designs | Kodex's answer |
|---|---|---|---|
| C1 | **Stateless execution.** Every request may hit a cold, empty instance. No shared memory, no session affinity. | Classic MCP servers keep an SSE session + in-memory DB handle alive between calls. PGlite state would evaporate between `test_sql_query` calls. | `mcp-handler@2` is **stateless by design** (MCP 2026-07-28: no sessions, `GET`/`DELETE` return 405). DB state is a **replayable ledger**, not a live connection — see `04-…md` §3. Every tool call is self-contained and idempotent. |
| C2 | **Max duration 300 s** (Hobby default *and* ceiling; no extended duration). | A naive `await deployment.untilReady()` can block for 4+ minutes and still time out, killing the whole MCP request. | **No long blocking polls.** `get_preview_deployment` has a `wait_seconds` arg capped at **120 s** with an internal hard stop at 170 s, then returns `{state:"BUILDING", poll_again_in: 15}`. The *client* loops, not the function. Budget per call is enforced with an `AbortController` deadline. |
| C3 | **Read-only filesystem except `/tmp`** (~512 MB, ephemeral, per-instance). | PGlite's Node FS backend wants a writable data dir. Nothing can be persisted to the repo checkout. | PGlite runs **in-memory** (`new PGlite()`), with `/tmp/kodex/<sessionId>.tar.gz` used only as a best-effort *warm cache* (`dumpDataDir`/`loadDataDir`). A cache miss is never an error — it just replays the ledger. |
| C4 | **Cold starts** (~300“900 ms base; PGlite's ~3 MB WASM adds ~400“800 ms to first instantiation). | Every DB tool call pays WASM boot. | PGlite is **lazily imported** (`await import("@electric-sql/pglite")`) inside DB tools only, so GitHub/Vercel tools never pay for it. Module-scope caching reuses the instance on warm invocations. Enabling **Fluid Compute** (free, on by default for new projects) keeps instances warm across calls and makes the warm path the common path. |
| D5 | **No background jobs / no cron on the critical path.** | Can't "watch" a deployment server-side. | The polling loop lives in the **AI client's turn loop**, which is exactly where it belongs — the model decides whether to keep waiting or give up. |
| C6 | **50 MB compressed function bundle.** | Pulling in `@octokit/rest` (full), Prisma engines, or a Postgres server would blow it. | Use `octokit`'s REST plugin only, `postgres` (porsager, ~50 KB) instead of `pg`, PGlite's WASM traced explicitly via `outputFileTracingIncludes`. Target bundle < 12 MB. |
| C7 | **No persistent secret store.** | Nowhere to persist multi-user OAuth sessions or token tables. | Stateless auth only: static `MCP_AUTH_SECRET` bearer tokens for CLI clients, plus a built-in stateless HMAC-signed OAuth 2.0 server (RFC 8414 / 9728 / 7591, consented via `DASHBOARD_PASSWORD`) for web MCP clients. All secrets live only in Vercel env vars. |
| C8 | **The deployment URL is public.** Anyone who guesses it can POST to `/api/mcp`. | A naked MCP endpoint = remote code/commit execution for the internet. | Bearer auth (`MCP_AUTH_SECRET`) is mandatory and fail-closed on `/api/mcp`: unset or < 32 chars → **503 `Server misconfigured`**; wrong/missing bearer → **401**. Separately, `/` is gated by `DASHBOARD_PASSWORD` (fail-closed if unset or < 8 chars) using an `HttpOnly; SameSite=Strict` HMAC cookie. Neither password is editable from the UI. See `06-…md`. |
| C9 | **Vercel request/response body limit (4.5 MB).** | A `read_files_batch` over a monorepo could exceed it. | Hard caps: 20 files/call, 100 KB/file after truncation, 400 KB total response, enforced *before* serialisation. |
| C10 | **Hobby = 1 concurrent build on the app's project**, and builds are queued. | Two rapid `commit_multiple_files` calls can cancel the first deployment. | `get_preview_deployment` resolves deployments by **commit SHA**, never "latest", so a superseded build is detected as `CANCELED` rather than silently mis-reported. |

---

## 5. Key architectural decisions

| ID | Decision | Rationale | Rejected alternative |
|---|---|---|---|
| AD-1 | **Streamable HTTP only** (MCP 2026-07-28), no SSE, no stdio. | `mcp-handler@2` dropped SSE entirely; stateless HTTP maps 1:1 onto serverless. Redis no longer needed. | SSE + Redis (`mcp-handler@1`) — adds a paid dependency and a session store for zero benefit. |
| AD-2 | **Git Data API for commits**, not the Contents API. | Contents API = one commit per file. Git Data API = N files in **one** commit, atomic, and it can delete and rename in the same tree. | `PUT /contents/{path}` per file — noisy history, non-atomic, triggers N deployments. |
| AD-3 | **The AI never pushes to `main`.** Only `preview/*` branches + PRs. | The whole value proposition is "see it before it lands". Enforced server-side so prompt injection in repo files can't talk the model out of it. | Trusting the system prompt. |
| AD-4 | **DB state = replayable SQL ledger**, not a live connection. | The only model that survives C1. Also gives `generate_migration_file` its input for free — the ledger *is* the migration. | Serialising a PGlite tarball to Vercel Blob (extra service, extra config, 4.5 MB body risk). |
| AD-5 | **Dual DB mode**, embedded first. | Zero-config must actually be zero-config. Mode B exists because a preview URL with an empty DB is only half a preview. | Requiring a staging DB (kills the 1-click promise) or shelling to `supabase` CLI (no binary in the sandbox). |
| AD-6 | **19 tools max (<4.5k schema tokens), not 90.** | The official GitHub MCP's tool list costs more tokens than most tasks. A small, composite tool set (`read_files_batch`, surgical `patch` mode, multi-repo `list_repos` / `create_repo`, gated `merge_pr`) is the product. | Proxying the official MCPs. |
| AD-7 | **Single-tenant, env-var config.** | No DB, no auth provider, no migrations for *this* app. The user's fork *is* their account. | Multi-tenant with a Postgres user table. |
| AD-9 | **One `ai/<ai_name>/` workspace per assistant, and nothing else.** | Multiple AIs work on the same repo. Each gets exactly two artefacts — a single rolling `handoff.md` and `db/*.sql` — so a repo worked on by Claude, Gemini and Cursor stays legible instead of accumulating dozens of `NOTES-2026-12-11-v3.md` files. Branches are namespaced the same way. | A free-form scratch directory, or shared files that two assistants race to overwrite. |
| AD-8 | **Vercel REST API, not the Vercel CLI or `@vercel/sdk`.** | Plain `fetch` keeps the bundle tiny and makes every call auditable in `lib/vercel/client.ts`. | `@vercel/sdk` — larger, and we use 3 endpoints. |

---

## 6. Request lifecycle (what actually happens on one tool call)

```
POST /api/mcp
  │
  ├─ 1. Edge/Node entry, runtime="nodejs", maxDuration=300
  ├─ 2. withMcpAuth → verifyToken(req, bearer)
  │       └─ timingSafeEqual(bearer, MCP_AUTH_SECRET)   ─ fail → 401 + WWW-Authenticate
  ├─ 3. createMcpHandler dispatch → tools/call
  ├─ 4. zod v4 parse of arguments                        ─ fail → structured validation error
  ├─ 5. guards: assertBranchAllowed / assertPathAllowed  ─ fail → isError result, never a throw
  ├─ 6. domain call (github | vercel | db) with AbortController deadline
  ├─ 7. token-budget shaping (truncate, prune, dedupe)
  ├─ 8. redactSecrets(response)                          ─ scrub env values + token-shaped strings
  └─ 9. { content:[{type:"text", text: JSON.stringify(payload) }], structuredContent: payload }
```

Steps 5, 7 and 8 are **non-bypassable chokepoints** — every tool returns through the same `respond()` helper in `lib/mcp/respond.ts`. That is what makes the guarantees in `06-…md` real rather than aspirational.

---

## 7. What "done" looks like for v1.0

- [ ] Fork → deploy → green dashboard in under 5 minutes, with no local tooling.
- [ ] A cold client can go from "read my repo" to "here is your preview URL" in ≤ 8 tool calls.
- [ ] A deliberately broken TypeScript edit is detected from build logs and fixed autonomously within 2 attempts.
- [ ] A `CREATE TABLE` + RLS policy change round-trips into a runnable `migration.sql` that Supabase accepts first try.
- [ ] All 12 tool schemas total < 3,000 tokens (measured, asserted in a test).
- [ ] An unauthenticated `POST /api/mcp` returns 401 with zero information disclosure; a server with no `MCP_AUTH_SECRET` returns 503 instead.
