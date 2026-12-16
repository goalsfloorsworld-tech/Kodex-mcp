# Step-by-Step Setup Plan (`kodex-mcp`)

This guide walks you through setting up `kodex-mcp` from scratch — **what is required**, **what is optional**, **how to configure each service**, and **recommended best practices**.

---

## 0. Required vs. Optional Overview

You do **not** need every variable on day one. `kodex-mcp` dynamically enables tools on `/api/mcp` based on what you connect:

| Variable | Required? | What It Enables | Notes / Recommendation |
|---|---|---|---|
| `DASHBOARD_PASSWORD` | **Required** | Unlocks the web console at `/` | Min 8 chars. Completely separate from `MCP_AUTH_SECRET`. Never editable from UI. |
| `MCP_AUTH_SECRET` | **Required** | Authenticates AI clients on `/api/mcp` (`Bearer` token) | Min 32 chars (`openssl rand -hex 32`). Without it, `/api/mcp` returns `503`. |
| `GITHUB_TOKEN` | **Recommended** (Required for repo/code tools) | Exposes 10 GitHub tools (+ `merge_pr` if enabled) + DB schema/ledger tools | Multi-repo capable. Fine-grained PAT (add optional Actions & Commit statuses: Read for `get_ci_checks`). |
| `KODEX_VERCEL_TOKEN` | **Optional** | Exposes `get_preview_deployment`, `get_build_logs`, `inspect_preview_url`, `get_runtime_logs` | Omit if you don't use Vercel previews (`KODEX_`-prefixed to avoid Vercel system env collision). |
| `KODEX_VERCEL_TEAM_ID` | **Optional** | Team-scoped Vercel API access | **Required if your Vercel projects belong to a Team** (otherwise Vercel returns 404). |
| `KODEX_VERCEL_PROTECTION_BYPASS` | **Optional** | Sent via `x-vercel-protection-bypass` header by `inspect_preview_url` & preview links | Only needed if Vercel Deployment Protection is enabled on your preview apps. |
| `GITHUB_REPO` | **Optional** | Default fallback `owner/name` when `repo` arg is omitted | Leave blank for pure multi-repo mode (`list_repos` → pass `repo`). |
| `KODEX_VERCEL_PROJECT_ID` | **Optional** | Fallback Vercel Project ID if auto-matching misses | Usually unnecessary because Kodex auto-matches `owner/repo` via Vercel `/v9/projects`. |
| `STAGING_DB_URL` | **Optional** | Mode B: runs SQL sandbox against a real throwaway Postgres | Leave blank for Mode A (zero-config embedded PGlite WASM). **Never** use production DB URL. |
| `ALLOW_MERGE` | **Optional** | Exposes `merge_pr` (gated CI/preview + 10m `/merge` approval link) | Default `false` (`merge_pr` hidden; never merges directly from AI calls even when `true`). |

### What tools appear for each setup?
- **`GITHUB_TOKEN` + `KODEX_VERCEL_TOKEN` + `ALLOW_MERGE=true`** → **19 tools** (10 GitHub + `merge_pr` + 4 Vercel + 3 DB Sandbox + 1 `get_setup_status`)
- **`GITHUB_TOKEN` + `KODEX_VERCEL_TOKEN`** (default `ALLOW_MERGE=false`) → **18 tools** (`merge_pr` hidden)
- **`GITHUB_TOKEN` only** (no Vercel) → **14 tools** (Vercel tools completely hidden; 15 if `ALLOW_MERGE=true`)
- **`STAGING_DB_URL` only** (no GitHub, no Vercel) → **4 tools** (3 DB Sandbox + 1 `get_setup_status`)
- **Minimal (`DASHBOARD_PASSWORD` + `MCP_AUTH_SECRET` only)** → **1 tool** (`get_setup_status`)

---

## Step 1: Generate Your Two Separate Passwords

Keep these **completely different** from each other:

1. **`DASHBOARD_PASSWORD`** (for humans opening `/` in a browser):
   - Choose any strong passphrase of **at least 8 characters**.
2. **`MCP_AUTH_SECRET`** (for AI clients calling `/api/mcp`):
   - Generate a 64-character hex secret:
     ```bash
     openssl rand -hex 32
     ```
   - On Windows PowerShell if `openssl` isn't installed:
     ```powershell
     node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
     ```

> **Why two passwords?** Compromising your dashboard password won't expose a bearer token for `/api/mcp`, and rotating `DASHBOARD_PASSWORD` immediately invalidates old browser sessions without breaking any connected AI clients.

---

## Step 2: Create Your GitHub Token (`GITHUB_TOKEN`)

Choose the token style that matches how you plan to use Kodex:

### Option A — Fine-grained PAT (Recommended for existing repos)
Go to **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
- **Repository access:** Select **Only select repositories** and pick all repositories you want your AIs to work on (1 or many).
- **Repository permissions:**
  - **Contents:** Read and write
  - **Metadata:** Read-only
  - **Pull requests:** Read and write
  - **Actions & Commit statuses *(optional)*:** Read-only (lets `get_ci_checks` and `merge_pr` pre-flight gates inspect workflow runs and failed job logs; Fine-grained PATs do not have a separate "Checks" permission, and omitted permissions degrade gracefully with warnings)
- **Everything else:** No access (especially keep **Workflows** write and **Secrets** disabled).

> **Important limitation of Fine-grained PATs:** If a fine-grained PAT is locked to *"Only select repositories"*, GitHub returns `403` when calling `create_repo`. If you want AI assistants to create brand-new repositories via `create_repo`, use Option B below (or create the repo on GitHub first and add it to the PAT).

### Option B — Token with Repo Creation (`create_repo`)
- Either create a **Fine-grained PAT** with *"All repositories"* + **Administration: Read & write** (if available for your account/org) + **Contents: Read & write** + **Pull requests: Read & write**, **or**
- Use a **Classic PAT** with the `repo` scope (do **not** grant `workflow` or `admin:org`).

---

## Step 3: (Optional) Create a Vercel Token (`KODEX_VERCEL_TOKEN`)

Skip this step if you only want GitHub + DB Sandbox tools.

1. Go to **Vercel → Account Settings → Tokens → Create**.
2. Set Scope to the **Team** (or Personal Account) that owns your target app projects.
3. Copy the token → set it as **`KODEX_VERCEL_TOKEN`** (Vercel reserves `VERCEL_TOKEN` as a system variable, so Kodex uses the `KODEX_` prefix).
4. If your apps live under a Vercel Team:
   - Go to **Team Settings → General → Team ID** → copy it as `KODEX_VERCEL_TEAM_ID`.

> **How auto-matching works:** You do **not** need `KODEX_VERCEL_PROJECT_ID`. Whenever you pass `repo: "owner/app"` to `get_preview_deployment` or `get_build_logs`, Kodex queries `GET /v9/projects` and automatically matches the Vercel project linked to that GitHub repository.

---

## Step 4: (Optional) Set Up a Throwaway Staging DB (`STAGING_DB_URL`)

By default, Kodex boots an in-memory **PGlite** (Postgres WASM) database seeded from your repo's SQL migrations or Prisma schema (**Mode A — zero config**).

Add `STAGING_DB_URL` **only** if you want your preview deployments and SQL tests to run against a real Postgres instance with seed data (**Mode B**):
1. Create a **separate, disposable** Supabase branch or Neon database (never production).
2. Copy its transaction-pooler Postgres URL (avoid putting `prod` in the host or DB name, or Kodex will refuse it as a safety guard).
3. Set it as `STAGING_DB_URL`.

---

## Step 5: Deploy to Vercel (or Run Locally)

### A. Deploy to Vercel (Recommended — Free Hobby Plan)
1. Fork this repository to your GitHub account.
2. Open **Vercel → Add New Project → Import `kodex-mcp`** (or use the README **Deploy with Vercel** button).
3. In **Environment Variables**, add:
   - **Required:** `DASHBOARD_PASSWORD`, `MCP_AUTH_SECRET`
   - **Core:** `GITHUB_TOKEN`
   - **Optional:** `KODEX_VERCEL_TOKEN`, `KODEX_VERCEL_TEAM_ID`, `STAGING_DB_URL`, `ALLOW_MERGE=false`
4. Click **Deploy**.
   - **Wait ~60 seconds** for Next.js 16 + PGlite WASM tracing to complete.

### B. Run Locally (Development / Testing)
```bash
cp .env.example .env.local
# Fill DASHBOARD_PASSWORD, MCP_AUTH_SECRET, GITHUB_TOKEN (and optional KODEX_VERCEL_TOKEN) in .env.local
npm install
npm run dev
```
Open `http://localhost:3000`.

---

## Step 6: Unlock Dashboard & Verify Health

1. Open your deployed URL (`https://<your-kodex>.vercel.app/`) or `http://localhost:3000`.
2. You will see the **Sign in to console** lock screen. Enter your `DASHBOARD_PASSWORD`.
3. Verify the 4 status cards:
   - **Configuration:** `DASHBOARD_PASSWORD` ok, `MCP_AUTH_SECRET` ok, `GitHub token` valid + pushable repo count, `Vercel` valid + linked project count (if configured).
   - **Connected repositories:** Each accessible repo shows `Vercel · <project>` (auto-matched) or `GitHub only`.
   - **Database sandbox:** `Sandbox self-test` passes (confirms PGlite WASM is bundled properly).
   - **Tools exposed:** Confirms exact active tool count (e.g. `14`, `18`, or `19`).
4. Click **Re-run checks** anytime after changing Vercel env vars + redeploying.

---

## Step 7: Connect Your AI Clients

Inside the unlocked dashboard, open the **Connect your AI client** card and copy the pre-filled snippet for your client:

- **Claude Code:**
  ```bash
  claude mcp add --transport http kodex \
    https://<your-kodex>.vercel.app/api/mcp \
    --header "Authorization: Bearer <MCP_AUTH_SECRET>"
  ```
- **Cursor** (`.cursor/mcp.json` or `~/.cursor/mcp.json`), **Claude Desktop**, **Gemini CLI**, **VS Code**: copy directly from the dashboard tabs.
- **Gemini Web / Claude Web (Custom Connectors):** Use the built-in **OAuth 2.0** credentials shown on the unlocked dashboard (`/.well-known/oauth-authorization-server` + `/oauth/authorize` gated by `DASHBOARD_PASSWORD`).

Verify from terminal:
```bash
curl -s -X POST https://<your-kodex>.vercel.app/api/mcp \
  -H "Authorization: Bearer $MCP_AUTH_SECRET" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

---

## Step 8: Best Practices for Daily Use

1. **Multi-Repo Workflow:**
   - Start prompts with: *"List my repos and work on `owner/my-app`"* — the AI calls `list_repos`, sees all pushable repos + linked Vercel projects, and passes `repo: "owner/my-app"` to every tool.
   - To start a brand-new project: *"Create a new private repo named `my-saas` and link it to Vercel"* (`create_repo` with `link_vercel: true`).
2. **Safe Merge Workflow (`ALLOW_MERGE=false` vs `/merge` Gate):**
   - Keep `ALLOW_MERGE=false` to let the AI open PRs (`create_or_merge_pr`) while you merge on GitHub.
   - Or set `ALLOW_MERGE=true` to expose `merge_pr`: it runs CI + Vercel `READY` gates and gives you a 10-minute HMAC-signed `/merge` link where you confirm the merge with 1 click behind `DASHBOARD_PASSWORD` (preventing silent AI merges even with client auto-allow).
3. **Surgical Edits & Live Verification:** The AI can use `operation: "patch"` on `commit_multiple_files` for targeted hunks on large files, `inspect_preview_url` to verify live SSR routes, and `get_runtime_logs` to debug preview 500s.
4. **Never touch production DB automatically:** Run SQL safely via `test_sql_query`, let `generate_migration_file` output a verified, idempotent SQL file under `ai/<ai_name>/db/`, then paste it into Supabase SQL Editor yourself after merging.
5. **Cross-AI Handoff:** Each assistant writes a single rolling `ai/<ai_name>/handoff.md`. To switch from Claude to Gemini/Cursor, prompt: *"Call `read_ai_handoffs` in `owner/my-app` and continue."*
6. **If a Secret Leaks:**
   - Rotate `MCP_AUTH_SECRET` or `DASHBOARD_PASSWORD` in Vercel → Redeploy.
   - Revoke `GITHUB_TOKEN` / `KODEX_VERCEL_TOKEN` immediately.
   - Audit recent commits on `<ai_name>/*` branches.
