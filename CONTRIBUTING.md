# Contributing

## Principles — please read before opening a PR

1. **The tool count is a budget, not a target.** `tests/schema-budget.test.ts` fails the build above 4,500 tokens of combined schema (up to 19 tools). A new tool needs a strong case; a new *argument* needs a cheap description.
2. **Composite over granular.** If a workflow needs three calls, make it one. `read_files_batch`, not `read_file`.
3. **Dependencies are expensive.** Fourteen runtime packages today. Justify any addition in the PR description.
4. **Guard rails are not negotiable.** PRs that weaken branch protection, path blocking, secret scanning or output redaction will be closed. If you extend a guard, extend its test in the same PR.
5. **Every tool returns through `lib/mcp/respond.ts`.** No exceptions — that is what makes redaction and budgeting provable rather than conventional.
6. **Errors are returned, never thrown.** A thrown error becomes an opaque JSON-RPC internal error the model cannot act on. Return `fail(code, message, fix)` with an actionable `fix`.

## Architecture in one paragraph

`app/api/mcp/route.ts` contains no business logic: it composes `withMcpAuth(createMcpHandler(registerAllTools, …))` behind a 503 misconfiguration check. Every tool lives in `lib/tools/*`, delegates to a domain module in `lib/github`, `lib/vercel` or `lib/db`, and returns through `lib/mcp/respond.ts`. Guards live in `lib/guards/*` and are called from the domain modules, before any network work. The full design is in [`plan/`](plan/).

## Local setup

```bash
cp .env.example .env.local      # at minimum MCP_AUTH_SECRET, GITHUB_TOKEN, GITHUB_REPO
npm install
npm run dev                     # http://localhost:3000
npm test                        # guards, migration compiler, log extraction, schema budget
npm run typecheck
npm run lint
npm run mcp:inspect             # MCP Inspector → http://localhost:3000/api/mcp
```

In the Inspector choose transport **Streamable HTTP** and add the header `Authorization: Bearer <your MCP_AUTH_SECRET>`.

## Before you push

```bash
npm run typecheck && npm test && npm run build
```

All three must pass. CI runs the same three plus `npm audit --omit=dev --audit-level=high`.

## Good first issues

- **A build-log parser for another framework.** `lib/vercel/logs.ts` has a signature table and a structured extractor; Vite, Astro, SvelteKit and Remix each have a recognisable error shape. Add a fixture in `tests/fixtures/` and a case in `tests/log-extraction.test.ts`.
- **A schema-bootstrap adapter.** `lib/db/bootstrap.ts` probes for Supabase, Prisma, Drizzle and generic SQL. Atlas, Sqitch and Flyway layouts would be welcome.
- **A client-config tab.** `app/page.tsx` → `snippets()`. Add your MCP client, and link its upstream docs in the note.
- **Improving the Prisma translator.** `translatePrisma()` covers the 80% case; composite keys and native type attributes are not handled. It is honest about this — making it less approximate is a real contribution.
- **Documentation and translations.**

## Testing conventions

- Guard behaviour is tested **exhaustively and by enumeration** — every blocked path, every protected branch, every secret pattern. These lists are the security contract; a table-driven test is the right shape.
- Test the **false positives** too. `tests/guards.test.ts` asserts that `CREATE POLICY … TO service_role` and `process.env.SUPABASE_SERVICE_ROLE_KEY` commit cleanly. A guard that fires on the correct pattern trains people to disable it.
- Build-log tests use **real response fixtures**, including both the nested and flat event shapes the Vercel API emits.
- Do not add tests that need network access or real credentials.

## Commit and PR style

- Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`), first line ≤ 72 characters.
- One logical change per PR.
- If you change a guard, say in the PR description what an attacker could do before and after.
