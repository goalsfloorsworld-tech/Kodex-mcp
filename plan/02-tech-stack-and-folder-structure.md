# 02 — Tech Stack & Folder Structure

All versions below were resolved from the npm registry on **2026-12-11**. Pin with `^` on minors, exact on anything load-bearing.

---

## 1. Dependency manifest

### 1.1 Runtime dependencies

| Package | Version (latest on 2026-12-11) | Pin | Why |
|---|---|---|---|
| `next` | `16.5.1` | `^16.5.1` | App Router, Route Handlers, `outputFileTracingIncludes` for the WASM, RSC dashboard. |
| `react` / `react-dom` | `19.3.1` | `^19.3.1` | Peer of Next 16. |
| `mcp-handler` | `2.5.0` | `^2.5.0` | Vercel's MCP adapter. **2.x is stateless** — no Redis, no SSE. Gives `createMcpHandler`, `withMcpAuth`, `protectedResourceHandler`. |
| `@modelcontextprotocol/server` | `2.5.0` | `^2.5.0` | **Required peer of `mcp-handler@2`.** This is the MCP SDK v2 server package — *not* `@modelcontextprotocol/sdk@1.x`. Source of `registerTool`, `AuthInfo`, `ServerOptions`. |
| `@opentelemetry/api` | `^1.9.0` | `^1.9.0` | Declared peer of `mcp-handler@2`. |
| `@vercel/otel` | `^2.0.0` | `^2.0.0` | Declared peer of `mcp-handler@2`; powers Vercel's MCP observability (one span per MCP message). |
| `zod` | `4.6.7` | `^4.6.7` | **Must be v4** (`mcp-handler@2` requires `zod@^4.2.0`). Schemas are passed as full `z.object({…})` Standard Schemas, not raw shapes. |
| `octokit` | `^5` (or `@octokit/rest` `22.0.1`) | `^22.0.1` | GitHub REST + Git Data API with types. Tree-shakes acceptably; see §1.4 for the slim alternative. |
| `@electric-sql/pglite` | `0.6.3` | `0.6.3` *(exact)* | Embedded WASM Postgres for Mode A. Pin exact — WASM asset paths have moved between minors. |
| `postgres` | `4.3.0` | `^4.3.0` | Porsager's driver for Mode B (`STAGING_DB_URL`). ~50 KB, zero deps, works on serverless; **not** `pg` (bigger, native-ish deps). |

### 1.2 Dev dependencies

| Package | Version | Pin | Note |
|---|---|---|---|
| `typescript` | latest is `7.0.2` | **`^5.9.0`** | ⚠️ TS 7 (the Go-port compiler) is `latest` but the Next 16 + `@types/*` ecosystem is still settling on it. **Ship v1 on TS 5.9**; file a follow-up issue to try `7.x` once `next lint`/`next build` are verified green. |
| `@types/node` | `^24` | `^24` | Node 22+ runtime. |
| `@types/react`, `@types/react-dom` | `^19` | `^19` | |
| `tailwindcss` | `4.3.5` | `^4.3.5` | v4 = CSS-first config, no `tailwind.config.js` needed; a single `@import "tailwindcss"` + `@theme` block. |
| `@tailwindcss/postcss` | `^4.3.5` | `^4.3.5` | Tailwind v4's PostCSS plugin (replaces `tailwindcss` + `autoprefixer` entries). |
| `vitest` | `^3` | `^3` | Unit tests for guards, redaction, ledger compiler, tree pruning. |
| `@biomejs/biome` | `^2` | `^2` | Lint + format in one, fast, no ESLint config sprawl. (Use `eslint-config-next` instead if you prefer.) |

### 1.3 Engines

```json
"engines": { "node": ">=22.0.0" }
```
`mcp-handler@2` requires Node ≥ 20; Vercel's MCP docs recommend ≥ 22. Set the Vercel project's Node version to **22.x**.

### 1.4 Bundle-size note (constraint C6)

`@octokit/rest@22` pulls the full plugin set (~1.2 MB unpacked). If the function bundle approaches the 50 MB limit (it will not, but for leanness), swap to:

```ts
import { Octokit } from "@octokit/core";
import { restEndpointMethods } from "@octokit/plugin-rest-endpoint-methods";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
const GH = Octokit.plugin(restEndpointMethods, retry, throttling);
```
This is the **recommended** form anyway, because `retry` + `throttling` give us secondary-rate-limit handling for free.

### 1.5 `package.json`

```json
{
  "name": "kodex-mcp",
  "version": "1.1.0",
  "private": false,
  "license": "MIT",
  "type": "module",
  "engines": { "node": ">=22.0.0" },
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "start": "next start",
    "lint": "biome check .",
    "format": "biome format --write .",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:watch": "vitest",
    "mcp:inspect": "npx @modelcontextprotocol/inspector"
  },
  "dependencies": {
    "@electric-sql/pglite": "0.6.3",
    "@modelcontextprotocol/server": "^2.5.0",
    "@octokit/core": "^7.0.0",
    "@octokit/plugin-rest-endpoint-methods": "^16.0.0",
    "@octokit/plugin-retry": "^8.0.0",
    "@octokit/plugin-throttling": "^11.0.0",
    "@opentelemetry/api": "^1.9.0",
    "@vercel/otel": "^2.0.0",
    "mcp-handler": "^2.5.0",
    "next": "^16.5.1",
    "postgres": "^4.3.0",
    "react": "^19.3.1",
    "react-dom": "^19.3.1",
    "zod": "^4.6.7"
  },
  "devDependencies": {
    "@biomejs/biome": "^2.0.0",
    "@tailwindcss/postcss": "^4.3.5",
    "@types/node": "^24.0.0",
    "@types/react": "^19.0.0",
    "@types/react-dom": "^19.0.0",
    "tailwindcss": "^4.3.5",
    "typescript": "^5.9.0",
    "vitest": "^3.0.0"
  }
}
```

---

## 2. Folder & file tree

```
kodex-mcp/
├── app/
│   ├── layout.tsx                      # root layout, dark-first, Inter + JetBrains Mono
│   ├── globals.css                     # @import "tailwindcss"; @theme { … }
│   ├── page.tsx                        # ← Setup & Status Dashboard (RSC, see 07-…md)
│   ├── api/
│   │   ├── mcp/
│   │   │   └── route.ts                # ← THE MCP ENDPOINT. ~60 lines; only wiring.
│   │   └── health/
│   │       └── route.ts                # JSON health probe used by the dashboard + uptime pings
│   └── .well-known/
│       └── oauth-protected-resource/
│           └── route.ts                # optional RFC 9728 metadata (protectedResourceHandler)
│
├── lib/
│   ├── config/
│   │   ├── env.ts                      # zod-validated process.env, single source of truth
│   │   └── constants.ts                # IGNORED_DIRS, LOCKFILES, BINARY_EXT, limits, budgets
│   │
│   ├── mcp/
│   │   ├── identity.ts                 # AI identity: clientInfo.name -> "claude" | "gemini" | ... | "ai"
│   │   ├── register.ts                 # registerAllTools(server) — the only place tools are added
│   │   ├── respond.ts                  # ok()/fail() → enforces redaction + budget on every exit
│   │   ├── errors.ts                   # ToolError taxonomy → actionable messages for the model
│   │   └── budget.ts                   # token estimation + truncation helpers
│   │
│   ├── github/
│   │   ├── client.ts                   # memoised Octokit factory (retry + throttling plugins)
│   │   ├── tree.ts                     # scan_repo_structure: recursive tree + prune + rollup
│   │   ├── files.ts                    # read_files_batch: parallel fetch, decode, truncate
│   │   ├── search.ts                   # search_code: GitHub code search + local fallback
│   │   ├── commit.ts                   # Git Data API atomic multi-file commit (05-…md §2)
│   │   ├── branch.ts                   # create_branch / resolve base sha / orphan-ledger init
│   │   └── pr.ts                       # create_or_merge_pr
│   │
│   ├── vercel/
│   │   ├── client.ts                   # thin fetch wrapper: auth header, teamId, retries, deadline
│   │   ├── deployments.ts              # find-by-sha, poll, normalise state
│   │   └── logs.ts                     # /v3/…/events → filter, dedupe, rank, truncate
│   │
│   ├── db/
│   │   ├── mode.ts                     # resolves Mode A vs Mode B from env
│   │   ├── pglite.ts                   # lazy import, instance cache, /tmp warm cache
│   │   ├── staging.ts                  # `postgres` driver, forced-transaction execution
│   │   ├── bootstrap.ts                # discover + load schema from the repo (04-…md §2)
│   │   ├── ledger.ts                   # session ledger: read/append/compact (04-…md §3)
│   │   ├── introspect.ts               # inspect_db_schema → compact digest
│   │   └── migration.ts                # ledger → idempotent migration.sql compiler
│   │
│   ├── guards/
│   │   ├── branches.ts                 # assertBranchAllowed()
│   │   ├── paths.ts                    # assertPathAllowed() — .env*, keys, lockfiles
│   │   ├── sql.ts                      # assertSqlAllowed() — destructive-statement policy
│   │   ├── redact.ts                   # redactSecrets() — env values + token-shaped patterns
│   │   └── ratelimit.ts                # in-memory + best-effort per-instance throttle
│   │
│   └── tools/                          # one file per tool: schema + handler, nothing else
│       ├── scan-repo-structure.ts
│       ├── read-files-batch.ts
│       ├── search-code.ts
│       ├── create-branch.ts
│       ├── commit-multiple-files.ts
│       ├── create-or-merge-pr.ts
│       ├── get-preview-deployment.ts
│       ├── get-build-logs.ts
│       ├── inspect-db-schema.ts
│       ├── test-sql-query.ts
│       ├── generate-migration-file.ts
│       └── get-setup-status.ts
│
│   (the AI workspace this server maintains inside the TARGET repo — not here:
│      ai/<ai_name>/handoff.md        one rolling summary, rewritten in place, <= 150 lines
│      ai/<ai_name>/db/<ts>_<slug>.sql generated migrations, attributed to their author)
│
├── components/
│   ├── CheckRow.tsx                    # ✅/❌/⚠️ one dependency's health
│   ├── ConfigTabs.tsx                  # client-component tabs: Claude / Cursor / Gemini / raw
│   ├── CopyButton.tsx                  # 'use client'
│   └── ui/                             # Badge, Card, Code, Callout — ~120 lines total
│
├── tests/
│   ├── guards.test.ts                  # branch + path + redaction (the security contract)
│   ├── tree-prune.test.ts
│   ├── migration-compiler.test.ts
│   ├── log-extraction.test.ts          # fixture Vercel event streams → expected error lines
│   └── fixtures/
│
├── public/
│   └── og.png
│
├── .env.example
├── .gitignore
├── biome.json
├── next.config.ts
├── postcss.config.mjs
├── tsconfig.json
├── vercel.json
├── vitest.config.ts
├── LICENSE                             # MIT
├── CONTRIBUTING.md
├── SECURITY.md
└── README.md
```

**Design rule:** `app/api/mcp/route.ts` contains *no business logic*. It composes `withMcpAuth(createMcpHandler(registerAllTools, options))` and exports. Every tool lives in `lib/tools/*` and returns through `lib/mcp/respond.ts`. This is what makes the guard rails in `06-…md` auditable in one `grep`.

---

## 3. `app/api/mcp/route.ts` — the shape

```ts
// app/api/mcp/route.ts
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { timingSafeEqual } from "node:crypto";
import { registerAllTools } from "@/lib/mcp/register";
import { env } from "@/lib/config/env";

// Vercel route-segment config. `maxDuration` is NO LONGER a createMcpHandler
// option in mcp-handler 2.x — it was removed. Set it here instead.
export const runtime = "nodejs";
export const maxDuration = 300;            // Hobby ceiling (and default)
export const dynamic = "force-dynamic";

const handler = createMcpHandler(registerAllTools, {
  serverInfo: { name: "kodex-mcp", version: "1.1.0" },
  verboseLogs: env.KODEX_VERBOSE === "1",
  maxSubscriptions: 0,                     // we expose no subscriptions/listen streams
  instructions: [
    "Kodex MCP drives a safe code+DB change loop on ONE repo.",
    "Typical order: scan_repo_structure -> read_files_batch -> create_branch ->",
    "commit_multiple_files -> get_preview_deployment -> (on ERROR) get_build_logs -> fix -> repeat.",
    "Direct commits to protected branches are refused by the server; always work on preview/*.",
    "For DB work: inspect_db_schema -> test_sql_query (sandbox) -> generate_migration_file.",
    "Never ask to read .env files; the server refuses and it is never necessary.",
  ].join(" "),
});

const verifyToken = async (
  _req: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> => {
  if (!bearerToken || !env.MCP_AUTH_SECRET) return undefined;
  const a = Buffer.from(bearerToken);
  const b = Buffer.from(env.MCP_AUTH_SECRET);
  if (a.length !== b.length) return undefined;       // length leak is acceptable; value is not
  if (!timingSafeEqual(a, b)) return undefined;
  return { token: bearerToken, scopes: ["kodex:all"], clientId: "owner", extra: {} };
};

const authed = withMcpAuth(handler, verifyToken, {
  required: true,                                     // MUST be true; requiredScopes alone does not gate
  requiredScopes: ["kodex:all"],
  resourceMetadataPath: "/.well-known/oauth-protected-resource",
});

/**
 * 503 BEFORE 401.
 * A server with no secret is MISCONFIGURED, not a request that failed to authenticate.
 * Returning 401 there sends the operator hunting for a bad client config when the real
 * fault is a missing env var. This check runs before withMcpAuth ever sees the request.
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

Notes that matter:
- `mcp-handler@2` serves MCP **2026-07-28** natively — stateless, no sessions. `GET`/`DELETE` session ops answer **405**; that is expected, not a bug.
- Tools are registered with **`server.registerTool(name, config, cb)`**. The variadic `server.tool(...)` form was removed in 2.x.
- `inputSchema` takes a **full Standard Schema** — `z.object({...})` — not a bare `{ foo: z.string() }` shape. This is the #1 migration gotcha from `@modelcontextprotocol/sdk@1`.
- Auth context inside a tool is `ctx.http?.authInfo` (it was `extra.authInfo` in 1.x).

---

## 4. `next.config.ts`

```ts
// next.config.ts
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,

  // 1) Keep PGlite OUT of the bundler. Its WASM + .data assets are loaded at
  //    runtime via relative paths; webpack/turbopack rewriting them breaks it.
  //    (Next 15+ name. In Next <15 this was experimental.serverComponentsExternalPackages.)
  serverExternalPackages: ["@electric-sql/pglite"],

  // 2) Because it is external, nft (node-file-trace) may not follow the .wasm/.data
  //    files into the Lambda bundle. Force them in, for the MCP route specifically.
  outputFileTracingIncludes: {
    "/api/mcp": [
      "./node_modules/@electric-sql/pglite/dist/*.wasm",
      "./node_modules/@electric-sql/pglite/dist/*.data",
      "./node_modules/@electric-sql/pglite/dist/**",
    ],
  },

  // 3) NO custom `webpack` override. Next 16 builds with Turbopack by default, and a
  //    webpack-only config key is ignored there — it would silently do nothing while
  //    forcing the slow path on anyone who runs `next build --webpack`. PGlite is
  //    external (above), so its WASM is never handed to a bundler in the first place.

  // 4) The dashboard is the only UI; no images from remote hosts.
  images: { unoptimized: true },

  // 5) Never leak the stack to the public dashboard.
  productionBrowserSourceMaps: false,

  headers: async () => [
    {
      source: "/api/mcp",
      headers: [
        { key: "Cache-Control", value: "no-store" },
        { key: "X-Content-Type-Options", value: "nosniff" },
      ],
    },
    {
      source: "/(.*)",
      headers: [
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Frame-Options", value: "DENY" },
      ],
    },
  ],
};

export default nextConfig;
```

### 4.1 Why both `serverExternalPackages` **and** `outputFileTracingIncludes`

This is the single most likely "works locally, 500s on Vercel" failure in the project.

| Symptom | Cause | Fix |
|---|---|---|
| `Error: ENOENT … pglite.wasm` in the function log | WASM not traced into the Lambda | `outputFileTracingIncludes` (above) |
| `WebAssembly.instantiate(): expected magic word` | Bundler rewrote the `.wasm` into a JS module | `serverExternalPackages` |
| `Cannot find module '@electric-sql/pglite/nodefs'` | Subpath export not traced | include `dist/**` (above) |
| Works on `next dev`, 2 s timeout on Vercel | Cold WASM boot inside a 2 s external call budget | lazy-import; raise the DB tool's internal deadline to 25 s |
| `WebAssembly … asyncWebAssembly` build error | a custom `webpack` config fighting Turbopack | there is no `webpack` key in our config — keep it that way |

**Acceptance test:** after the first deploy, call `inspect_db_schema` on a cold function. If it returns a schema digest, the WASM is traced correctly. Add this to the dashboard as a "Run sandbox self-test" button.

### 4.2 Turbopack caveat

Next 16 builds with Turbopack by default. `serverExternalPackages` is honoured by Turbopack, but if you hit WASM resolution errors during `next build`, fall back with `next build --webpack` (and set `"build": "next build --webpack"` in `package.json`). Note this in the README troubleshooting section.

---

## 5. `vercel.json`

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "framework": "nextjs",
  "regions": ["iad1"],
  "functions": {
    "app/api/mcp/route.ts": {
      "maxDuration": 300,
      "memory": 1024
    },
    "app/api/health/route.ts": {
      "maxDuration": 30,
      "memory": 1024
    }
  },
  "headers": [
    {
      "source": "/api/mcp",
      "headers": [{ "key": "Cache-Control", "value": "no-store, max-age=0" }]
    }
  ],
  "github": { "silent": true }
}
```

Notes:
- **`maxDuration: 300`** is the Hobby default *and* ceiling (Pro goes to 800 s configurable). Declaring it explicitly documents intent and survives a plan upgrade.
- **`memory: 1024`** is a safe default on every plan. PGlite needs ≥ 1 GB to be comfortable, and 1024 MB is accepted on Hobby *and* Pro without the per-plan validation errors a 2048 request can hit. Raise it only if you see `oomReport` on a real deployment.
- **`regions: ["iad1"]`** — put the function next to GitHub's and Vercel's APIs (both us-east). Cuts ~80“150 ms per external round trip, and `commit_multiple_files` makes N+4 of them.
- **`github.silent`** stops this repo's own deploy bot from commenting on PRs in the fork.
- Do **not** add a `crons` entry. Hobby allows cron, but nothing here needs it, and a cron hitting `/api/mcp` would be an unauthenticated request.

---

## 6. `tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["dom", "dom.iterable", "ES2023"],
    "module": "esnext",
    "moduleResolution": "bundler",
    "allowJs": false,
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noEmit": true,
    "esModuleInterop": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "skipLibCheck": true,
    "incremental": true,
    "jsx": "preserve",
    "plugins": [{ "name": "next" }],
    "paths": { "@/*": ["./*"] }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  "exclude": ["node_modules"]
}
```

`noUncheckedIndexedAccess` is deliberate: the log-parsing and tree-pruning code is full of array indexing, and this is where silent `undefined` bugs would live.

---

## 7. `postcss.config.mjs` + Tailwind v4

```js
// postcss.config.mjs
export default { plugins: { "@tailwindcss/postcss": {} } };
```

```css
/* app/globals.css */
@import "tailwindcss";

@theme {
  --color-bg:      oklch(0.17 0.012 265);
  --color-panel:   oklch(0.22 0.014 265);
  --color-border:  oklch(0.30 0.016 265);
  --color-fg:      oklch(0.95 0.004 265);
  --color-muted:   oklch(0.68 0.012 265);
  --color-ok:      oklch(0.72 0.17 150);
  --color-warn:    oklch(0.80 0.15  85);
  --color-err:     oklch(0.65 0.20  25);
  --color-accent:  oklch(0.70 0.16 250);
  --font-sans: "Inter", ui-sans-serif, system-ui, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
}
```

No `tailwind.config.js` — v4 is CSS-first. One file, one theme block.

---

## 8. Environment variables

### 8.1 Full table

| Variable | Required | Example | Validation | Used by |
|---|---|---|---|---|
| `MCP_AUTH_SECRET` | ✅ | `7f3a…` (64 hex) | `z.string().min(32)` | `verifyToken`. Generate: `openssl rand -hex 32`. |
| `GITHUB_TOKEN` | ✅ | `github_pat_11A…` | `z.string().startsWith("github_pat_").or(z.string().startsWith("ghp_"))` | all GitHub tools |
| `GITHUB_REPO` | ✅ | `acme/storefront` | `z.string().regex(/^[\w.-]+\/[\w.-]+$/)` | all GitHub tools |
| `KODEX_VERCEL_TOKEN` | ⬜ | `vercel_…` | `z.string().min(20).optional()` | preview tools |
| `KODEX_VERCEL_PROJECT_ID` | ⬜ | `prj_abc123` | `z.string().startsWith("prj_").optional()` | preview tools |
| `KODEX_VERCEL_TEAM_ID` | ⬜ | `team_xyz` | `z.string().startsWith("team_").optional()` | appended as `?teamId=` to every Vercel call |
| `STAGING_DB_URL` | ⬜ | `postgres://…` | `z.string().url().optional()` | DB **Mode B** |
| `DEFAULT_BASE_BRANCH` | ⬜ | `main` | default `"main"` | `create_branch`, `create_or_merge_pr` |
| `PROTECTED_BRANCHES` | ⬜ | `main,master,production,release/*` | CSV; **merged with**, never replaces, the built-in deny list | `guards/branches.ts` |
| `BRANCH_PREFIX` | ⬜ | `preview/` | **unset by default** — the prefix becomes `<ai_name>/` | `create_branch`. Set this to force one fixed prefix for every assistant. |
| `AI_WORKSPACE_DIR` | ⬜ | `ai` | default `"ai"` | root of the per-assistant workspace |
| `AI_NAME_OVERRIDE` | ⬜ | `claude` | optional | pins the AI slug when a client sends a useless `clientInfo.name` |
| `MIGRATIONS_DIR` | ⬜ | `supabase/migrations` | default auto-detect | `generate_migration_file` |
| `SCHEMA_SOURCE` | ⬜ | `supabase/schema.sql` | optional override | `db/bootstrap.ts` |
| `ALLOW_MERGE` | ⬜ | `true` | default `false` | gates `create_or_merge_pr({action:"merge"})` |
| `MAX_SELF_HEAL_ATTEMPTS` | ⬜ | `3` | default `3` | advertised to the model in `get_setup_status` |
| `KODEX_VERBOSE` | ⬜ | `1` | default off | `verboseLogs` |

### 8.2 `lib/config/env.ts`

```ts
import { z } from "zod";

const Env = z.object({
  MCP_AUTH_SECRET: z.string().min(32, "Use at least 32 chars: openssl rand -hex 32"),
  GITHUB_TOKEN: z.string().min(20),
  GITHUB_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Expected owner/repo"),
  KODEX_VERCEL_TOKEN: z.string().min(20).optional(),
  KODEX_VERCEL_PROJECT_ID: z.string().optional(),
  KODEX_VERCEL_TEAM_ID: z.string().optional(),
  STAGING_DB_URL: z.string().url().optional(),
  DEFAULT_BASE_BRANCH: z.string().default("main"),
  PROTECTED_BRANCHES: z.string().default(""),
  BRANCH_PREFIX: z.string().optional(),      // unset => "<ai_name>/"
  AI_WORKSPACE_DIR: z.string().default("ai"),
  AI_NAME_OVERRIDE: z.string().optional(),
  MIGRATIONS_DIR: z.string().optional(),
  SCHEMA_SOURCE: z.string().optional(),
  ALLOW_MERGE: z.enum(["true", "false"]).default("false"),
  MAX_SELF_HEAL_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  KODEX_VERBOSE: z.string().optional(),
});

// Parse LAZILY and NEVER throw at module scope — a throw here would 500 the
// dashboard, which is the one page that must render to tell the user what is wrong.
let cached: z.infer<typeof Env> | null = null;
export function tryEnv() {
  const r = Env.safeParse(process.env);
  if (r.success) cached = r.data;
  return r;
}
export const env = new Proxy({} as z.infer<typeof Env>, {
  get(_t, k: string) {
    if (!cached) { const r = tryEnv(); if (!r.success) return undefined; }
    return (cached as Record<string, unknown>)[k];
  },
});

/** Values that must never appear in any tool output. */
export function secretValues(): string[] {
  return [
    process.env.MCP_AUTH_SECRET, process.env.GITHUB_TOKEN,
    process.env.KODEX_VERCEL_TOKEN, process.env.STAGING_DB_URL,
  ].filter((v): v is string => !!v && v.length >= 12);
}
```

Lazy, non-throwing parsing is a deliberate design choice: a mis-typed env var must produce a **red row on the dashboard**, not a white-screen 500.

### 8.3 `.env.example`

```bash
# ─── Required ────────────────────────────────────────────────────────────────
# Shared secret your AI client sends as: Authorization: Bearer <value>
# Generate with:  openssl rand -hex 32
MCP_AUTH_SECRET=

# Fine-grained PAT scoped to ONE repository.
# Permissions: Contents: Read & write · Metadata: Read · Pull requests: Read & write
GITHUB_TOKEN=

# The repo Kodex operates on (not this repo).
GITHUB_REPO=your-org/your-app

# ─── Vercel preview tools (optional but recommended) ────────────────────────
# Account Settings -> Tokens. Scope it to the team that owns the app project.
KODEX_VERCEL_TOKEN=
# Optional fallback Vercel Project ID
KODEX_VERCEL_PROJECT_ID=
# Only if the project lives under a team/org
KODEX_VERCEL_TEAM_ID=

# ─── Database sandbox ───────────────────────────────────────────────────────
# Leave blank for Mode A (embedded PGlite, zero config).
# Set to a SECOND, throwaway Supabase/Neon project for Mode B.
# NEVER point this at production.
STAGING_DB_URL=

# ─── Behaviour (all optional) ───────────────────────────────────────────────
DEFAULT_BASE_BRANCH=main
# Leave BRANCH_PREFIX blank to get per-AI branches: claude/add-billing, gemini/fix-auth.
# Set it (e.g. preview/) to force one fixed prefix for every assistant.
BRANCH_PREFIX=
AI_WORKSPACE_DIR=ai
AI_NAME_OVERRIDE=
PROTECTED_BRANCHES=
MIGRATIONS_DIR=
SCHEMA_SOURCE=
ALLOW_MERGE=false
MAX_SELF_HEAL_ATTEMPTS=3
KODEX_VERBOSE=0
```

---

## 9. `lib/config/constants.ts` (the token-budget constants)

```ts
/**
 * Directories that are NEVER pruned, whatever other rules say.
 * `ai/` is the shared multi-AI workspace (ai/<ai_name>/handoff.md, ai/<ai_name>/db/*.sql):
 * it is small, high-signal, and the whole point is that other assistants can find it.
 */
export const NEVER_IGNORED_DIRS = new Set(["ai", "supabase", "prisma", "drizzle", "migrations"]);

export const IGNORED_DIRS = new Set([
  "node_modules", ".next", ".git", ".vercel", ".turbo", ".cache", ".yarn",
  "dist", "build", "out", "coverage", ".nyc_output", "target", "vendor",
  ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache",
  ".idea", ".vscode", ".svelte-kit", ".nuxt", ".astro", ".parcel-cache",
  "storybook-static", ".expo", "Pods", ".gradle", ".terraform",
]);

export const IGNORED_FILES = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock",
  "Cargo.lock", "poetry.lock", "Gemfile.lock", "composer.lock", "go.sum",
  ".DS_Store", "Thumbs.db", "next-env.d.ts", "tsconfig.tsbuildinfo",
]);

export const BINARY_EXT = new Set([
  "png","jpg","jpeg","gif","webp","avif","ico","bmp","tiff","svgz",
  "woff","woff2","ttf","otf","eot","mp4","webm","mov","mp3","wav","ogg",
  "pdf","zip","gz","tar","br","7z","rar","wasm","node","so","dylib","dll",
  "exe","bin","dat","class","jar","pyc","db","sqlite","sqlite3",
]);

/**
 * Env files that are SAFE to read: they hold variable NAMES, never values.
 * Checked BEFORE SECRET_PATH_PATTERNS, so the carve-out always wins.
 */
export const ALLOWED_ENV_FILES = [
  /(^|\/)\.env\.example$/i,
  /(^|\/)\.env\.sample$/i,
  /(^|\/)\.env\.template$/i,
  /(^|\/)\.env\.example\.[\w.-]+$/i,   // .env.example.local
];

export const SECRET_PATH_PATTERNS = [
  // Blocks .env, .env.local, .env.production, .env.development, .env.test, ...
  // ALLOWED_ENV_FILES above exempts .env.example / .env.sample / .env.template.
  /(^|\/)\.env($|\.)/i,
  /\.pem$/i, /\.key$/i, /\.p12$/i, /\.pfx$/i, /\.keystore$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i,
  /(^|\/)\.npmrc$/i, /(^|\/)\.pypirc$/i, /(^|\/)\.netrc$/i,
  /(^|\/)credentials(\.json)?$/i, /service[-_]?account.*\.json$/i,
  /(^|\/)\.aws\//i, /(^|\/)\.ssh\//i,
  /secrets?\.(json|ya?ml|toml)$/i,
];

export const LIMITS = {
  TREE_MAX_ENTRIES: 600,          // scan_repo_structure
  TREE_MAX_DEPTH: 8,
  BATCH_MAX_FILES: 20,            // read_files_batch
  FILE_MAX_BYTES: 100_000,        // per file, post-decode, pre-truncate
  FILE_MAX_LINES: 1_200,
  RESPONSE_MAX_BYTES: 400_000,    // well under Vercel's 4.5 MB
  SEARCH_MAX_RESULTS: 40,
  LOG_MAX_LINES: 60,              // get_build_logs
  LOG_LINE_MAX_CHARS: 400,
  COMMIT_MAX_FILES: 60,
  COMMIT_MAX_FILE_BYTES: 1_000_000,
  SQL_MAX_ROWS: 50,               // test_sql_query result rows
  POLL_MAX_WAIT_S: 120,           // get_preview_deployment client-visible cap
  HARD_DEADLINE_MS: 170_000,      // internal abort, well under maxDuration=300
} as const;
```

---

## 10. Local development

```bash
git clone https://github.com/<you>/kodex-mcp && cd kodex-mcp
cp .env.example .env.local        # fill in at minimum MCP_AUTH_SECRET, GITHUB_TOKEN, GITHUB_REPO
npm install
npm run dev                       # http://localhost:3000  → dashboard
npm run mcp:inspect               # MCP Inspector → http://localhost:3000/api/mcp
```

In the Inspector, set transport **Streamable HTTP** and add header
`Authorization: Bearer <your MCP_AUTH_SECRET>`.

**Test matrix before tagging v1.0**

| Case | How |
|---|---|
| Cold-start WASM | `vercel --prod`, wait 10 min, call `inspect_db_schema` |
| 50-file commit | `commit_multiple_files` with generated fixtures |
| Build failure loop | commit a deliberate `const x: number = "s"` |
| Protected-branch refusal | `create_branch({name:"main"})` → must fail with a clear message |
| Secret refusal | `read_files_batch({paths:[".env.local"]})` → must fail, no partial content |
| Unauthed request | `curl -X POST .../api/mcp` → 401 + `WWW-Authenticate` |
