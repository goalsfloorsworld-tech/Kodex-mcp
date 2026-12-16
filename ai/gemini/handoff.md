# Gemini Handoff

## Objective
Synchronize all public and internal documentation (`README.md`, `SECURITY.md`, `SETUP.md`, `CONTRIBUTING.md`, and `plan/*`) with Kodex MCP `v1.1.0` ahead of open-source launch.

## Decisions
- Replaced placeholder `<you>/kodex-mcp` clone snippet in `README.md` with a clickable **Deploy with Vercel** button targeting `md-neyab/Kodex-mcp`.
- Updated outbound-host / SSRF claims in `README.md` and `SECURITY.md` to accurately document `api.github.com`, `api.vercel.com`, and project-verified Vercel preview hosts used exclusively by `inspect_preview_url` (`redirect: "manual"`).
- Removed stale "No OAuth" and "v2.0 real OAuth / multi-repo" references across `README.md`, `SECURITY.md`, `SETUP.md`, and `plan/*`; accurately documented single-owner stateless OAuth 2.0 (RFC 8414/9728/7591) as shipped in v1.0/v1.1 and scoped v2.0 to multi-user team RBAC & audit logs.
- Clarified GitHub Fine-grained PAT permissions (`Actions` + `Commit statuses` Read-only, since Fine-grained PATs have no separate `Checks` permission).
- Updated stale `v1.0.0`, `3,000` token budget, and `npm audit` references in `CONTRIBUTING.md` and `plan/*`.

## Files changed
- `README.md`
- `SECURITY.md`
- `SETUP.md`
- `CONTRIBUTING.md`
- `plan/01-overview-and-architecture.md`
- `plan/02-tech-stack-and-folder-structure.md`
- `plan/03-mcp-tools-specification.md`
- `plan/05-vercel-preview-and-autodebug-loop.md`
- `plan/06-security-and-guardrails.md`
- `plan/07-setup-dashboard-and-opensource-launch.md`
- `ai/gemini/handoff.md`

## Next steps
- Approve and merge via the 1-click `/merge?challenge=...` link after CI and Vercel preview pass.
- Record a 35–45s demo video and upload the GitHub social preview image before publishing launch posts.
