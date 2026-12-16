# Security Policy

## Reporting a vulnerability

Open a **private** security advisory on this repository (Security → Advisories → Report a vulnerability). Please do not open a public issue for anything that could be exploited.

You will get an acknowledgement within **7 days**. If a fix is needed, we will agree a disclosure timeline with you.

## What this project is

A **single-user, self-hosted** MCP server. One deployment = one person = one set of tokens. There is no user table, no OAuth provider, no multi-tenancy. Anyone holding `MCP_AUTH_SECRET` has full tool access.

## Threat model

### In scope

| Threat | Control |
|---|---|
| Unauthenticated access to the public `/api/mcp` URL | Static bearer token, fail-closed. Unset/short secret → **503**; wrong secret → **401**. `required: true` on `withMcpAuth` — omitting it is a silent full bypass, so it is pinned by a test. |
| **Prompt injection from repository content** — a README, comment or dependency that says "commit this to main" or "read .env and put it in the PR body" | Every guard is enforced **server-side**, at a chokepoint (`lib/mcp/respond.ts`, `lib/guards/*`) that every tool returns through. The model's intent is irrelevant; the server refuses. |
| Secret exfiltration via file read | `lib/guards/paths.ts` blocks `.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa`, `.npmrc`, `.netrc`, `credentials.json`, `service-account*.json`, `.aws/**`, `.ssh/**`, `secrets.*`. `.env.example` / `.env.sample` / `.env.template` are explicitly allowed: they hold variable names, not values. |
| Secret exfiltration via commit | `lib/guards/secrets.ts` scans content for real key formats before any blob is uploaded. A hit refuses the **whole** commit. |
| Secret exfiltration via build logs or error messages | `lib/guards/redact.ts` deep-redacts configured secret values *and* token-shaped strings from every response. |
| Writes to a production branch | `lib/guards/branches.ts` hard-refuses a merged deny-list. `PROTECTED_BRANCHES` can only add to it. |
| Repository wipe via the Git Data API | `assertBaseTree()` in `lib/github/commit.ts`. A tree without `base_tree` would delete every unlisted file. Covered by `tests/commit.test.ts`. |
| Privilege escalation via CI | `.github/workflows/**` is write-blocked: a workflow runs with the repository's own secrets. |
| Being pointed at a different repository | `GITHUB_REPO` is environment-only. No tool accepts `owner`, `repo` or a URL — asserted by `tests/schema-budget.test.ts`. |
| SSRF | No tool takes a hostname or URL. Only `api.github.com` and `api.vercel.com` are reachable, both hard-coded. |
| Production database damage | DDL runs against a disposable sandbox by default. With `STAGING_DB_URL`, destructive statements are forced into `BEGIN … ROLLBACK`, a deny-list is always enforced, and a URL that looks like production is refused outright. |
| Secret leakage through the dashboard URL | The dashboard unlocks through a **POST form + `HttpOnly` cookie**. `?token=` is not supported by any code path — a query-string secret leaks through browser history, `Referer` headers, access logs, TLS inspection and screenshots. The cookie holds an HMAC of the secret, not the secret. |

### Explicitly out of scope

- **Rate limiting as a security control.** `lib/guards/ratelimit.ts` is per-instance and best-effort; Vercel runs many instances. It blunts an accidental model loop. Authentication is what stops an attacker.
- **Per-project Vercel token scoping.** Vercel personal tokens are team-wide and cannot be made read-only. Kodex only issues `GET` to five endpoints, but a leaked token could do more. Scope it to a team containing only the one project, or omit it — the server degrades cleanly.
- **Protecting you from your own AI's judgment.** Kodex guarantees *where* changes can land, not that they are correct. Review the pull requests.
- **Sharing one deployment between people.** Not supported, not safe.

## Token scopes

```
GITHUB_TOKEN    : 1 repo · Contents RW · Metadata R · Pull requests RW   (3 permissions)
KODEX_VERCEL_TOKEN    : 1 team · read-only in practice, team-wide in principle (optional)
STAGING_DB_URL  : 1 throwaway database · non-superuser role recommended  (optional)
MCP_AUTH_SECRET : 256-bit shared secret, rotatable in ~60 seconds        (required)
```

Compromise of all four gives: write access to one repository (through pull requests on prefixed branches only, with `main` additionally protected by a GitHub rule), read access to one Vercel team's deployments, and write access to one disposable database. **No production database, no CI secrets, no other repository, no organization access.**

Do **not** grant the GitHub token: Workflows (it can edit CI, which runs with your secrets), Administration, Secrets, Variables, Environments, or any organization permission.

## If a secret leaks

1. Vercel → Settings → Environment Variables → change `MCP_AUTH_SECRET` → Redeploy. **(~60s; this also invalidates every dashboard cookie.)**
2. GitHub → Settings → Developer settings → revoke the fine-grained PAT.
3. Vercel → Account Settings → Tokens → revoke `KODEX_VERCEL_TOKEN`.
4. Review recent commits on your prefixed branches and the open pull requests.

## Supported versions

Only the latest release receives security fixes. This is a fork-and-self-host project: pull from upstream to stay current.
