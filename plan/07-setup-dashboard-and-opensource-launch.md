# 07 — Setup Dashboard & Open-Source Launch

Two jobs: make the first five minutes work, and make the repo something a stranger will trust enough to fork.

---

## 1. The Setup & Status Dashboard (`/`)

### 1.1 Purpose

The dashboard is gated behind `DASHBOARD_PASSWORD` (fail-closed if unset or < 8 chars). Once unlocked, it answers three questions in order:

1. **Is it working?** — live health checks against the real APIs, not just "is the env var present".
2. **Why isn't it working?** — a specific remediation for each failure, with the exact click path.
3. **How do I connect?** — copy-paste config for every major MCP client, plus the exact active tool list exposed on `/api/mcp`.

It is a React Server Component. Checks run on the server, in parallel, on every unlocked load, with a **Re-run checks** button to refresh on demand.

### 1.2 Layout

```
┌──────────────────────────────────────────────────────────────────────────┐
│  ⟲ kodex-mcp                                      v1.1.0 · — All good  │
│    Self-hosted unified MCP for GitHub + Vercel + DB                      │
├──────────────────────────────────────────────────────────────────────────┤
│                                                                          │
│  ┌─ 1 · Configuration ───────────────────────────────────── 4/5 ──────┐  │
│  │ ✅  MCP auth secret      set · sha256:3f9a21c8 · 64 chars          │  │
│  │ ✅  GitHub token         valid · fine-grained · expires in 73 days │  │
│  │ ✅  Repository           ——————/————————  · default branch: main   │  │
│  │     └ Contents: write · Pull requests: write · Metadata: read      │  │
│  │ ✅  Vercel token         valid · account: —————                    │  │
│  │ ⚠️  Vercel project       prj_———  — not linked to a Git repository │  │
│  │     └ Preview tools will return PENDING_CREATION forever.          │  │
│  │       Fix: Vercel → your project → Settings → Git → Connect        │  │
│  └────────────────────────────────────────────────────────────────────┘  │
│                                                                          │
│  ┌─ 2 · Database sandbox ─────────────────────────────────────────────┐  │
│  │ ✅  Mode                 Embedded PGlite (zero-config)             │  │
│  │ ✅  Schema source        supabase/migrations/*.sql · 3 files       │  │
│  │ ✅  Sandbox self-test    boots in 612 ms · 7 tables introspected   │  │
│  │ —‹   Staging DB           not configured  ·  [Why add one? →]       │  │
│  │                                            [ Run self-test again ] │  │
│  └────────────────────────────────────────────────────────────────────┘  │
│                                                                          │
│  ┌─ 3 · Security posture ─────────────────────────────────────────────┐  │
│  │ ✅  Protected branches   main, master, production, prod, develop,  │  │
│  │                          staging, release/*  (+ repo default)      │  │
│  │ ✅  PR merge gate        disabled — merge directly on GitHub       │  │
│  │ ⚠️  GitHub branch rule   not detected on `main`  ·  [How to add →] │  │
│  │ ✅  Secret path blocking .env*, *.pem, *.key, id_rsa, credentials  │  │
│  └────────────────────────────────────────────────────────────────────┘  │
│                                                                          │
│  ┌─ 4 · Connect your AI client ───────────────────────────────────────┐  │
│  │  Endpoint   https://acme-kodex.vercel.app/api/mcp        [copy]  │  │
│  │  Transport  Streamable HTTP   ·   Auth: Bearer token                │  │
│  │                                                                     │  │
│  │ ┌ Claude Code │ Claude Desktop │ Cursor │ Gemini CLI │ VS Code │ … ┐│  │
│  │ │                                                                 ││  │
│  │ │  claude mcp add --transport http kodex \                      ││  │
│  │ │    https://acme-kodex.vercel.app/api/mcp \                    ││  │
│  │ │    --header "Authorization: Bearer <YOUR_MCP_AUTH_SECRET>"      ││  │
│  │ │                                              [ copy snippet ]   ││  │
│  │ └─────────────────────────────────────────────────────────────────┘│  │
│  │  ðŸ”’ Secret hidden.  [ Unlock –¸ ]  ← POST form, sets an HttpOnly     │  │
│  │     cookie. The secret never appears in a URL.                      │  │
│  └────────────────────────────────────────────────────────────────────┘  │
│                                                                          │
│  ┌─ 5 · Tools exposed (18) ───────────────────────────────────────────┐  │
│  │  list_repos · create_repo · scan_repo_structure · read_files_batch │  │
│  │  search_code · create_branch · commit_multiple_files · …           │  │
│  │                                  ~4,100 tokens of schema total     │  │
│  └────────────────────────────────────────────────────────────────────┘  │
│                                                                          │
│  Docs · GitHub · Report an issue · MIT                                   │
└──────────────────────────────────────────────────────────────────────────┘
```

Masked values (`————`) become real only after the operator unlocks the page through the **POST unlock form** (a Server Action that verifies the secret with `timingSafeEqual` and sets an `HttpOnly; Secure; SameSite=Strict` `kodex_ui` cookie holding an HMAC of the secret, never the secret). `?token=` query unlocking is **not supported** — it would leak the secret into browser history, `Referer` headers and Vercel access logs. Full rationale and code in `06-…md` §9.

### 1.3 The checks, precisely

Each is a `Promise.allSettled` entry with a 6-second timeout; a slow API degrades one row to ⚠️ "could not verify", never the whole page.

| # | Check | Call | ✅ | ⚠️ | ❌ + remediation |
|---|---|---|---|---|---|
| 1 | Auth secret | local | present, ≥ 32 chars | 16“31 chars | missing/short → "Generate with `openssl rand -hex 32`, add as `MCP_AUTH_SECRET` in Vercel → Settings → Environment Variables, then redeploy. **Until this is set, the MCP endpoint rejects every request.**" |
| 2 | GitHub token valid | `GET /user` | 200 | — | 401 → "Token invalid or expired. Create a new fine-grained PAT." |
| 3 | Token type | prefix | `github_pat_` | `ghp_` → "Classic token: it can reach **all** your repositories. A fine-grained token scoped to one repo is strongly recommended." | — |
| 4 | Token expiry | `github-authentication-token-expiration` response header | > 14 days | ≤ 14 days → "Expires {date}. Rotate it now." | expired |
| 5 | Repo reachable | `GET /repos/{owner}/{repo}` | 200 | — | 404 → "Repo not found, or the token has no access to it. Check `GITHUB_REPO` is `owner/name` and that the PAT lists this repository under 'Only select repositories'." |
| 6 | Repo permissions | same response `.permissions` | `push: true` | `push:false` → "Read-only: commits will fail. Set Contents to **Read and write**." | — |
| 7 | PR permission | `GET /repos/{o}/{r}/pulls?per_page=1` | 200 | 403 → "Add **Pull requests: Read and write**." | — |
| 8 | Branch protection on `main` | `GET /repos/{o}/{r}/branches/{default}/protection` | 200 → "protected" | 404 → "Recommended: Settings → Rules → New ruleset → Require a pull request. Kodex already refuses to write to `main`; this makes it impossible." | — |
| 9 | Vercel token | `GET /v2/user` | 200 | not set → "Preview tools disabled. GitHub and DB tools still work." (this is —‹, a supported state, not an error) | 403 → "Token lacks access. If the project is in a team, set `KODEX_VERCEL_TEAM_ID`." |
| 10 | Vercel project | `GET /v9/projects/{id}` | 200 | `link == null` → "Project is not connected to a Git repo; deployments will never be found." | 404 → "Wrong `KODEX_VERCEL_PROJECT_ID`. Find it at Project → Settings → General → Project ID." |
| 11 | Project ↔ repo match | `project.link.repo` vs `GITHUB_REPO` | match | mismatch → "This Vercel project builds `{a}` but `GITHUB_REPO` is `{b}`. You will commit to one repo and watch the other." | — |
| 12 | DB mode | env | resolved | — | — |
| 13 | Schema source | repo tree probe | found, N files listed | nothing found → "No schema detected. The sandbox will start empty. Set `SCHEMA_SOURCE` if your schema lives elsewhere." | — |
| 14 | **Sandbox self-test** | boot PGlite → shims → baseline → `information_schema` | boots + table count + ms | slow (> 3 s) | throws → "PGlite failed to start. This usually means the WASM was not traced into the function bundle — check `outputFileTracingIncludes` in `next.config.ts`." |
| 15 | Staging DB | `SELECT 1` + `current_database()` | connected, PG version | host looks like production → **red** "This appears to be a production database. Kodex will refuse to run DDL until `STAGING_DB_ACKNOWLEDGED=true`." | connection error with the PG message (redacted) |

Check 14 is the important one. It is the only way to find the WASM-bundling failure (`02-…md` §4.1) before the model trips over it mid-task, and it is why there is a **Run self-test again** button.

### 1.4 `/api/health`

Same checks, JSON, for uptime monitors and for `get_setup_status`:

```http
GET /api/health            → public: booleans + statuses only, no identifiers
GET /api/health?deep=1     → adds live API validation (slower)
Authorization: Bearer …    → unlocks identifiers (repo name, project id, …)
                             (the API takes the secret in a HEADER, never a query param)
```

```json
{
  "status": "degraded",
  "version": "1.1.0",
  "checks": {
    "auth_secret":   { "ok": true },
    "github_token":  { "ok": true, "detail": "fine-grained, expires in 73d" },
    "github_repo":   { "ok": true, "detail": "contents:write, pulls:write" },
    "vercel_token":  { "ok": true },
    "vercel_project":{ "ok": false, "level": "warn", "detail": "not linked to a Git repository",
                       "fix": "Vercel -> Project -> Settings -> Git -> Connect a repository" },
    "db_sandbox":    { "ok": true, "detail": "pglite booted in 612ms, 7 tables" },
    "staging_db":    { "ok": null, "detail": "not configured" }
  },
  "tools": 12
}
```

`status ∈ {healthy, degraded, broken}`. HTTP 200 for healthy/degraded, 503 for broken (auth secret missing or GitHub unusable) — so an uptime monitor pages on the states that actually matter.

---

## 2. Client configuration snippets

Shipped as a tabbed component. **Verify each format against the client's current docs at implementation time** — these change. Each tab also links to the upstream doc.

### Claude Code (CLI)
```bash
claude mcp add --transport http kodex \
  https://<your-app>.vercel.app/api/mcp \
  --header "Authorization: Bearer <YOUR_MCP_AUTH_SECRET>"
```

### Claude Desktop / claude.ai — Custom Connector
Settings → Connectors → **Add custom connector**
```
Name: kodex
URL:  https://<your-app>.vercel.app/api/mcp
```
Remote connectors that need a static bearer header are best added via the client's header field where available. If the installed version offers no header field, use the `mcp-remote` bridge below.

### Claude Desktop — `claude_desktop_config.json` (stdio bridge fallback)
`~/Library/Application Support/Claude/claude_desktop_config.json` (macOS)
`%APPDATA%\Claude\claude_desktop_config.json` (Windows)
```json
{
  "mcpServers": {
    "kodex": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote",
        "https://<your-app>.vercel.app/api/mcp",
        "--header", "Authorization: Bearer <YOUR_MCP_AUTH_SECRET>"
      ]
    }
  }
}
```

### Cursor — `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global)
```json
{
  "mcpServers": {
    "kodex": {
      "url": "https://<your-app>.vercel.app/api/mcp",
      "headers": { "Authorization": "Bearer <YOUR_MCP_AUTH_SECRET>" }
    }
  }
}
```

### Gemini CLI — `~/.gemini/settings.json` (global) or `.gemini/settings.json` (project)
```json
{
  "mcpServers": {
    "kodex": {
      "httpUrl": "https://<your-app>.vercel.app/api/mcp",
      "headers": { "Authorization": "Bearer ${KODEX_SECRET}" }
    }
  }
}
```
`httpUrl` selects Streamable HTTP (`url` is the SSE form). Gemini CLI expands `$VAR` / `${VAR}` inside `headers`, so the secret can stay in your shell environment rather than in the file — worth calling out in the UI.

### VS Code — `.vscode/mcp.json`
```json
{
  "servers": {
    "kodex": {
      "type": "http",
      "url": "https://<your-app>.vercel.app/api/mcp",
      "headers": { "Authorization": "Bearer ${input:kodex_secret}" }
    }
  },
  "inputs": [
    { "id": "kodex_secret", "type": "promptString",
      "description": "Kodex MCP auth secret", "password": true }
  ]
}
```

### Generic Streamable HTTP
```
Endpoint:   https://<your-app>.vercel.app/api/mcp
Transport:  Streamable HTTP  (MCP 2026-07-28; stateless — GET/DELETE answer 405 by design)
Method:     POST
Headers:    Authorization: Bearer <YOUR_MCP_AUTH_SECRET>
            Content-Type: application/json
            Accept: application/json, text/event-stream
```

### Verify from a terminal
```bash
curl -s -X POST https://<your-app>.vercel.app/api/mcp \
  -H "Authorization: Bearer $KODEX_SECRET" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 400
```
Expect a JSON-RPC result listing 12 tools. A 401 means the secret is wrong; a 503 means `MCP_AUTH_SECRET` is unset on the server.

---

## 3. Dashboard implementation notes

```
app/page.tsx                 RSC. Runs checks in parallel, renders sections.
                             export const dynamic = "force-dynamic";
                             export const revalidate = 0;
app/actions.ts               "use server" — unlockDashboard / lockDashboard
components/UnlockForm.tsx    POST form + Lock button (useActionState)
app/api/health/route.ts      Same check functions, JSON output.
lib/checks/index.ts          runAllChecks(opts: { deep, unlocked }): Check[]
components/CheckRow.tsx      icon + label + detail + collapsible fix
components/ConfigTabs.tsx    'use client' — tabs + CopyButton
components/CopyButton.tsx    'use client' — navigator.clipboard with a fallback
```

- Every check returns `{ id, label, level: "ok"|"warn"|"error"|"info", detail, fix?, docUrl? }`.
- `unlocked` is derived **only** from a valid `kodex_ui` cookie keyed on `DASHBOARD_PASSWORD`, which is only ever set by the `unlockDashboard` Server Action. There is no query-string path, and `/` stays fail-closed until `DASHBOARD_PASSWORD` (≥ 8 chars) is set and entered.
- The page sets `Cache-Control: no-store`; the layout sets `Referrer-Policy: no-referrer`.
- Rotating `DASHBOARD_PASSWORD` invalidates every existing cookie for free, because the cookie value is an HMAC keyed on `DASHBOARD_PASSWORD`. `MCP_AUTH_SECRET` is strictly for `/api/mcp`.
- No client-side state beyond the active tab. No analytics, no third-party scripts, no fonts from a CDN (self-hosted via `next/font`) — a self-hosted security tool should make zero outbound requests from the browser.
- Dark-first, single column, max-width 900 px. Readable on a phone, because people will check this from one.

---

## 4. Deploy with Vercel button

### 4.1 The URL

```
https://vercel.com/new/clone
  ?repository-url=https%3A%2F%2Fgithub.com%2F<owner>%2Fkodex-mcp
  &project-name=kodex-mcp
  &repository-name=kodex-mcp
  &demo-title=Kodex%20MCP
  &demo-description=Self-hosted%20unified%20MCP%20server%20for%20GitHub%20%2B%20Vercel%20%2B%20database%20previews
  &demo-url=https%3A%2F%2Fkodex-mcp-demo.vercel.app
  &env=DASHBOARD_PASSWORD,MCP_AUTH_SECRET,GITHUB_TOKEN,KODEX_VERCEL_TOKEN
  &envDescription=Kodex%20needs%20a%20shared%20secret%2C%20a%20GitHub%20fine-grained%20PAT%2C%20the%20repo%20to%20operate%20on%2C%20and%20(optionally)%20a%20Vercel%20token%20for%20preview%20builds
  &envLink=https%3A%2F%2Fgithub.com%2F<owner>%2Fkodex-mcp%23environment-variables
```

Markdown badge for the README:
```markdown
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2F<owner>%2Fkodex-mcp&project-name=kodex-mcp&repository-name=kodex-mcp&env=DASHBOARD_PASSWORD,MCP_AUTH_SECRET,GITHUB_TOKEN,KODEX_VERCEL_TOKEN&envDescription=Dashboard%20password%2C%20MCP%20bearer%20secret%2C%20GitHub%20PAT%2C%20and%20optional%20Vercel%20token&envLink=https%3A%2F%2Fgithub.com%2F<owner>%2Fkodex-mcp%23environment-variables)
```

Notes:
- `env` lists only the four that matter at deploy time. Optional ones (`KODEX_VERCEL_TEAM_ID`, `STAGING_DB_URL`, `ALLOW_MERGE`, …) can be added later.
- Vercel's clone flow marks every listed `env` as required, so `KODEX_VERCEL_TOKEN`/`KODEX_VERCEL_PROJECT_ID` are prefixed with `KODEX_` (to avoid Vercel's reserved `VERCEL_*` system variables) and described as optional in `envDescription` and the README.
- `envLink` points at the README anchor with the step-by-step for each value, including the exact GitHub PAT permission screenshots.

### 4.2 Post-deploy onboarding

The dashboard detects a first run (no `GITHUB_TOKEN`) and renders a **setup wizard** instead of the status grid: four numbered cards, each with the exact click path, a "paste it here to check it" field that validates client-side-free (posts to `/api/health?deep=1` with the candidate value, never stores it), and a final "Add these to Vercel → Settings → Environment Variables → Redeploy".

---

## 5. Repository structure for launch

```
kodex-mcp/
├── README.md
├── LICENSE                      MIT
├── SECURITY.md
├── CONTRIBUTING.md
├── CODE_OF_CONDUCT.md           Contributor Covenant 2.1
├── CHANGELOG.md                 Keep a Changelog
├── .env.example
├── .github/
│   ├── workflows/ci.yml         typecheck · lint · test · build · npm audit
│   ├── dependabot.yml           npm + github-actions, weekly
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml       asks for: client, dashboard status, redacted logs
│   │   └── feature_request.yml
│   └── pull_request_template.md
└── docs/
    ├── setup.md                 the long-form version of the wizard
    ├── tools.md                 the 12 tools, with example calls
    ├── database.md              Mode A vs Mode B, migrations, limitations
    ├── security.md              threat model + token scopes
    ├── troubleshooting.md       the error table below
    └── architecture.md          condensed from plan/01
```

The `plan/` directory itself ships in the repo. It is unusually good onboarding material for contributors, and it is honest about the limitations.

---

## 6. `README.md` structure

```markdown
<h1 align="center">⟲ Kodex MCP</h1>
<p align="center">
  One self-hosted MCP endpoint that closes the loop:
  <b>read repo → change code → test SQL → preview deploy → self-heal → ship</b>
</p>
<p align="center">
  [Deploy button] [MIT badge] [CI badge] [MCP spec badge]
</p>

> 60-second demo GIF: a prompt in Claude -> a live preview URL -> a PR.

## Why
   (the five-context-switch table from plan/01 §1)

## What you get
   12 tools, ~2.6k tokens of schema. One commit, not ten. A preview URL
   before anything touches main. SQL proven in a sandbox before it touches
   production.

## How it works
   (the ASCII diagram + the 8-step loop)

## Quick start (5 minutes)
   1. Deploy  [button]
   2. Create a GitHub fine-grained PAT   (exact permissions, with a screenshot)
   3. Create a Vercel token              (optional)
   4. Generate MCP_AUTH_SECRET           `openssl rand -hex 32`
   5. Open your dashboard -> all green
   6. Connect your client                (tabbed snippets)
   7. Try it: "Scan my repo and add a dark-mode toggle on a preview branch."

## The 12 tools
   (table: name · what it does · why it is cheaper than the official MCP)

## Database sandbox
   Mode A vs Mode B table. What migration.sql looks like. Limitations
   (Prisma-only repos, unsupported extensions) stated up front.

## Working with more than one AI
   Branches are namespaced per assistant: `claude/add-billing`, `gemini/fix-auth`.
   Each assistant keeps ONE rolling `ai/<name>/handoff.md` and writes its
   migrations to `ai/<name>/db/`. Hand work from Claude to Gemini by telling
   the second one: "read ai/claude/handoff.md and continue."

## Security model
   What it protects against. What it does NOT. Token scopes. The checklist.

## Environment variables
   (the full table from plan/02 §8 — this is what envLink points to)

## Troubleshooting
   (table below)

## FAQ
   - Does this cost anything?  No. Hobby + free tokens.
   - Can my team share one?    No — single-user by design. Each person forks.
   - Can I use several AIs?    Yes. Each gets its own `<name>/*` branches and
                               `ai/<name>/` workspace. That is the point.
   - Does it work with GitLab / Netlify / Railway?  Not in v1. Issue #___.
   - Can it merge to main for me?  Never silently — with ALLOW_MERGE=true it
                                  verifies CI/preview gates and mints a 1-click /merge approval link behind DASHBOARD_PASSWORD.
   - Does it send my code anywhere?  Only to GitHub and Vercel, both yours.
     No telemetry, no third parties. Grep the repo for `fetch(`.

## Comparison
   (vs official GitHub MCP · vs Vercel MCP · vs a local IDE agent)

## Roadmap · Contributing · License
```

### 6.1 Troubleshooting table (also `docs/troubleshooting.md`)

| Symptom | Cause | Fix |
|---|---|---|
| Client shows 0 tools | wrong/missing bearer header | check the `Authorization` header; verify with the `curl` above |
| Every call **401** | the server HAS a secret; your client is sending the wrong one (or none) | compare the fingerprint on `/` with your client config |
| Every call **503** | the server has NO `MCP_AUTH_SECRET` | add it in Vercel → Settings → Environment Variables → Redeploy. 503 is always a server problem, never a client one. |
| `PROTECTED_BRANCH` when you asked for `main` | by design | Kodex writes only to `<ai_name>/*` branches and opens a PR |
| Two AIs overwriting each other | both using the same branch | they shouldn't — branches are namespaced per assistant. Check `get_setup_status` → `ai.name`; set `AI_NAME_OVERRIDE` if a client reports a useless `clientInfo.name` |
| `PENDING_CREATION` forever | Vercel project not linked to the repo, or an `ignoreCommand` skipped the branch | dashboard check #10/#11 |
| `NOT_FOUND` on Vercel calls | project is in a team, `KODEX_VERCEL_TEAM_ID` unset | set it |
| `inspect_db_schema` throws | PGlite WASM not traced into the bundle | `outputFileTracingIncludes` in `next.config.ts`; run the dashboard self-test |
| `ENOENT … pglite.wasm` | same | same |
| Commits succeed, no deployment | "Automatic deployments from Git" off | Vercel → Project → Settings → Git |
| `PROTECTED_BRANCH` on a branch you expected to work | it matches a built-in pattern (`dev`, `staging`, `release/*`) | pick a `preview/*` name |
| Build logs are empty | deployment is `QUEUED`/`CANCELED`, not `ERROR` | only call `get_build_logs` on `ERROR` |
| SQL works in the sandbox, fails in Supabase | an extension or `auth.*` object the shim faked | check the migration's warnings; test in Mode B |
| Tool times out at ~25 s | long ledger, cold WASM | `generate_migration_file` to checkpoint, then start a new session |

---

## 7. `LICENSE` and legal

**MIT.** The permissive choice is correct here: the whole point is that people fork and self-host. A copyleft licence would deter exactly the audience this is for.

```
MIT License

Copyright (c) 2026 <your name>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, …
```

Also in the README:
- **Not affiliated** with Anthropic, Vercel, GitHub, Google, Supabase, or Cursor. "MCP" is an open protocol; the client names are used nominatively.
- **No warranty**, stated plainly next to the security section: this tool writes to your repository. Review its PRs.
- The demo deployment, if any, is connected to a disposable sandbox repo — never to anything real.

---

## 8. `CONTRIBUTING.md` — the essentials

```markdown
## Principles (please read before opening a PR)
1. **The tool count is a budget, not a target.** New tools need a strong case.
   `tests/schema-budget.test.ts` fails the build above 3,000 tokens of schema.
2. **Composite over granular.** If a workflow needs three calls, make it one.
3. **Dependencies are expensive.** 11 runtime packages today. Justify any addition
   in the PR description.
4. **Guard rails are not negotiable.** PRs that weaken branch protection, path
   blocking, or output redaction will be closed. Add a test if you extend them.
5. **Every tool returns through `respond.ts`.** No exceptions — that is what makes
   redaction and budgeting provable.

## Good first issues
- A build-log parser for another framework (Vite, Astro, SvelteKit, Remix)
- A schema-bootstrap adapter (Drizzle journal, Atlas, Sqitch)
- A client-config tab for another MCP client
- Translating docs

## Local setup
  cp .env.example .env.local && npm install && npm run dev
  npm test            # guards, compiler, log extraction
  npm run mcp:inspect # MCP Inspector against localhost:3000/api/mcp
```

---

## 9. Launch plan

### 9.1 Pre-launch gate

```
[ ] All six acceptance criteria in plan/01 §7 pass
[ ] Tested end-to-end from a clean fork by someone who did not write it
[ ] Tested with: Claude Code, Claude Desktop, Cursor, Gemini CLI  (document what works)
[ ] 60-second demo GIF (prompt -> preview URL -> PR), under 5 MB
[ ] README renders correctly on mobile GitHub
[ ] Deploy button works from a logged-out browser
[ ] Dashboard is clean on a fresh deploy with zero env vars (wizard, not a stack trace)
[ ] An unauthenticated POST returns 401 with no information disclosure
[ ] docs/ complete; plan/ included
[ ] Topics set: mcp, model-context-protocol, vercel, github, supabase, ai-agents,
    claude, cursor, nextjs, self-hosted
[ ] Social preview image set (Settings -> Social preview)
```

### 9.2 Launch sequence

| Day | Where | Angle |
|---|---|---|
| 0 | GitHub release `v1.1.0` + CHANGELOG | — |
| 0 | **Show HN** | *"Show HN: Self-hosted MCP server that gives Claude a safe preview-deploy loop"* — lead with the problem (five context switches), post the GIF, be present in the thread for the first 4 hours. HN responds to "I built the thing I needed", not to feature lists. |
| 0 | r/ClaudeAI, r/mcp | shorter, demo-first |
| 1 | X/Twitter thread | 6 posts: problem → GIF → architecture diagram → the DB sandbox → security model → repo link |
| 1 | MCP server directories | the official `modelcontextprotocol/servers` community list, `mcpservers.org`, Glama, Smithery, PulseMCP, Cursor Directory |
| 2 | r/nextjs, r/Supabase | the DB-sandbox angle specifically — it is the most novel part |
| 3 | dev.to / Hashnode long-form | *"Running Postgres in a Vercel serverless function to let an AI test migrations safely"* — the ledger-replay design is genuinely interesting and will carry the post |
| 7 | Product Hunt | only if week 1 showed traction |

### 9.3 Positioning

The one-liner: **"The official GitHub MCP gives your AI 90 tools and no deploy loop. Kodex gives it up to 19 tools (<4.5k tokens), a preview URL, and a safe 1-click merge gate."**

What to lead with, in order: (1) the preview URL before `main`, (2) multi-file atomic commits, (3) the DB sandbox and generated `migration.sql`, (4) self-hosted, free, MIT, (5) small token footprint.

What *not* to oversell: this is not an autonomous engineer. It is a tight loop with a human at the review step, by design — and saying so plainly is what earns trust with the HN audience.

### 9.4 Roadmap (public, in the README)

| Version | Theme |
|---|---|
| v1.0 *(shipped)* | Multi-repo GitHub + auto-matched Vercel + per-repo PGlite DB sandbox, built-in stateless OAuth 2.0 + Bearer auth, locked dashboard |
| v1.1 *(current)* | Up to 19 tools (<4.5k tokens): surgical `patch` commits, `get_ci_checks`, `inspect_preview_url`, `get_runtime_logs`, `read_ai_handoffs`, and 1-click `/merge` HMAC approval gate |
| v1.2 | Per-project Vercel Protection Bypass auto-resolution; more build-log parsers (Vite, Astro, SvelteKit, Remix); better Prisma/Drizzle bootstrap |
| v1.3 | Netlify + Cloudflare Pages adapters behind the same tool names; Docker / Node self-host guide |
| v2.0 | Multi-user team mode with per-user RBAC, audit logs, and per-repo token allow-lists |

---

## 10. Alternative repo names

Working name is **`kodex-mcp`** (confirmed). If the npm or GitHub name collides:

| Name | Pitch |
|---|---|
| `kodex-mcp` ← **chosen** | the inner dev loop, closed |
| `shipdeck-mcp` | "the deck you ship from" — reads well as a product |
| `loopback-mcp` | the self-healing build loop; slight DNS-term collision |
| `previewkit-mcp` | leads with the preview URL, the clearest single benefit |

Check availability on **GitHub**, **npm**, and **vercel.app** subdomain together before committing — the deploy button's default `project-name` becomes someone's subdomain.
