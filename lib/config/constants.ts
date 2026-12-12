/**
 * Token budgets, ignore lists and path policy.
 * Single source of truth — every tool reads its limits from here.
 */

/**
 * Directories that are NEVER pruned, whatever other rules say.
 * `ai/` is the shared multi-AI workspace (ai/<ai_name>/handoff.md, ai/<ai_name>/db/*.sql):
 * it is small, high-signal, and the whole point is that other assistants can find it.
 */
export const NEVER_IGNORED_DIRS: ReadonlySet<string> = new Set([
  "ai",
  "supabase",
  "prisma",
  "drizzle",
  "migrations",
]);

export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  "node_modules", ".next", ".git", ".vercel", ".turbo", ".cache", ".yarn",
  "dist", "build", "out", "coverage", ".nyc_output", "target", "vendor",
  ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache",
  ".idea", ".vscode", ".svelte-kit", ".nuxt", ".astro", ".parcel-cache",
  "storybook-static", ".expo", "Pods", ".gradle", ".terraform", ".output",
]);

export const IGNORED_FILES: ReadonlySet<string> = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock",
  "Cargo.lock", "poetry.lock", "Gemfile.lock", "composer.lock", "go.sum",
  ".DS_Store", "Thumbs.db", "next-env.d.ts", "tsconfig.tsbuildinfo",
]);

export const BINARY_EXT: ReadonlySet<string> = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp", "tiff", "svgz",
  "woff", "woff2", "ttf", "otf", "eot", "mp4", "webm", "mov", "mp3", "wav", "ogg",
  "pdf", "zip", "gz", "tar", "br", "7z", "rar", "wasm", "node", "so", "dylib", "dll",
  "exe", "bin", "dat", "class", "jar", "pyc", "db", "sqlite", "sqlite3",
]);

/**
 * Env files that are SAFE to read: they hold variable NAMES, never values.
 * Checked BEFORE SECRET_PATH_PATTERNS, so the carve-out always wins.
 */
export const ALLOWED_ENV_FILES: readonly RegExp[] = [
  /(^|\/)\.env\.example$/i,
  /(^|\/)\.env\.sample$/i,
  /(^|\/)\.env\.template$/i,
  /(^|\/)\.env\.example\.[\w.-]+$/i, // .env.example.local
];

export const SECRET_PATH_PATTERNS: readonly RegExp[] = [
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

/**
 * Writing to CI definitions is a privilege-escalation path: a workflow runs with
 * the repository's own secrets. Blocked for WRITES; reading them is fine.
 */
export const WRITE_BLOCKED_PATTERNS: readonly RegExp[] = [
  /^\.github\/workflows\//i,
  /^\.github\/actions\//i,
  /^\.gitlab-ci\.ya?ml$/i,
];

export const LIMITS = {
  TREE_MAX_ENTRIES: 600,
  TREE_MAX_DEPTH: 8,
  BATCH_MAX_FILES: 20,
  FILE_MAX_BYTES: 100_000,
  FILE_MAX_LINES: 1_200,
  RESPONSE_MAX_BYTES: 400_000,
  SEARCH_MAX_RESULTS: 40,
  LOG_MAX_LINES: 60,
  LOG_LINE_MAX_CHARS: 400,
  COMMIT_MAX_FILES: 60,
  COMMIT_MAX_FILE_BYTES: 1_000_000,
  COMMIT_MAX_TOTAL_BYTES: 8_000_000,
  SQL_MAX_ROWS: 50,
  POLL_MAX_WAIT_S: 120,
  HARD_DEADLINE_MS: 170_000,
  DB_DEADLINE_MS: 25_000,
  LEDGER_COMPACT_AT: 60,
  SCHEMA_MAX_FILES: 50,
  SCHEMA_MAX_BYTES: 2_000_000,
} as const;

/** The orphan branch the sandbox ledger lives on. A constant, never a parameter. */
export const LEDGER_BRANCH = "kodex/sessions";

/** Appended to every automated commit so CI/Vercel never builds ledger noise. */
export const SKIP_CI = "[skip ci]";

export const BUILTIN_PROTECTED_BRANCHES: readonly string[] = [
  "main", "master", "production", "prod", "release", "stable",
  "develop", "dev", "staging", "default", "trunk",
  "release/*", "releases/*", "hotfix/*", "v*.*.*",
];

/**
 * Extensions a user may reference in SQL. A staging Postgres (or real Supabase)
 * plausibly has all of these, so the SQL guard permits them.
 */
export const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  "pgcrypto", "uuid-ossp", "pg_trgm", "citext", "vector", "hstore",
  "btree_gin", "btree_gist", "unaccent", "postgis", "plpgsql",
]);

/**
 * Extensions the EMBEDDED sandbox can actually load (PGlite's contrib bundle).
 * A CREATE EXTENSION for anything outside this set is commented out of the
 * BASELINE replay only — the user's own statements are never rewritten,
 * because real Supabase does have them.
 */
export const SANDBOX_LOADABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  "pgcrypto", "uuid-ossp", "pg_trgm", "citext", "hstore",
  "btree_gin", "btree_gist", "unaccent", "plpgsql",
]);
