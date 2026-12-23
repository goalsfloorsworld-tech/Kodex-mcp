# Changelog

All notable changes to Kodex MCP are listed here. Versions follow semantic versioning.

## [Unreleased]

### Changed
- Repository hygiene: all `.env.*` files are now git-ignored except the placeholder templates (`.env.example`, `.env.sample`, `.env.template`).
- Contribution docs now explain how to open issues and pull requests and how to report security vulnerabilities privately; added an issue-template security contact link and a `CODEOWNERS` file.

## [1.1.0] - 2026-12-16

### Added
- Built-in OAuth 2.0 authorization server with dynamic client registration, so MCP clients can connect with an Allow flow instead of a pasted secret.
- Real one-click Deploy with Vercel button in the README quick start.
- OAuth documented in README, SECURITY and SETUP.

### Notes
- 19 tools across GitHub multi-repo work, Vercel preview checks and a safe database sandbox, on one self-hosted endpoint.
- Verified live on 16 December 2026 by connecting an MCP client through the OAuth flow and listing repositories end to end.

## [1.0.0]

- First public release: self-hosted multi-repo MCP endpoint with server-side write guards, protected branches, secret scanning and a database sandbox. Runs on Vercel Hobby.
