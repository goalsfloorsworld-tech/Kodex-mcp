import { z } from "zod";

/**
 * Environment contract.
 *
 * Parsing is LAZY and NEVER throws at module scope: a mis-typed variable must
 * produce a red row on the dashboard, not a white-screen 500 on the one page
 * whose job is to tell the operator what is wrong.
 */
const EnvSchema = z.object({
  MCP_AUTH_SECRET: z.string().min(32, "Use at least 32 chars: openssl rand -hex 32"),
  DASHBOARD_PASSWORD: z.string().min(8, "Use at least 8 chars"),
  GITHUB_TOKEN: z.string().min(20),
  GITHUB_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Expected owner/repo").optional(),

  KODEX_VERCEL_TOKEN: z.string().min(20).optional(),
  KODEX_VERCEL_PROJECT_ID: z.string().optional(),
  KODEX_VERCEL_TEAM_ID: z.string().optional(),
  KODEX_VERCEL_PROTECTION_BYPASS: z.string().optional(),

  STAGING_DB_URL: z.string().url().optional(),
  STAGING_DB_ACKNOWLEDGED: z.string().optional(),

  DEFAULT_BASE_BRANCH: z.string().default("main"),
  PROTECTED_BRANCHES: z.string().default(""),
  /** Unset => the prefix becomes `<ai_name>/`. Set => one fixed prefix for everyone. */
  BRANCH_PREFIX: z.string().optional(),
  AI_WORKSPACE_DIR: z.string().default("ai"),
  AI_NAME_OVERRIDE: z.string().optional(),

  MIGRATIONS_DIR: z.string().optional(),
  SCHEMA_SOURCE: z.string().optional(),
  ALLOW_MERGE: z.string().default("false"),
  MAX_SELF_HEAL_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  KODEX_VERBOSE: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

/** Only the fields that are actually present, so partial configs still render. */
export function tryEnv(): z.ZodSafeParseResult<Env> {
  return EnvSchema.safeParse(process.env);
}

function raw(key: string): string | undefined {
  const v = process.env[key];
  return v === undefined || v === "" ? undefined : v;
}

/**
 * Lenient accessor. Never throws, never caches across requests (serverless
 * instances are reused and env can change between deployments).
 */
export const env = {
  get MCP_AUTH_SECRET() { return raw("MCP_AUTH_SECRET"); },
  get DASHBOARD_PASSWORD() { return raw("DASHBOARD_PASSWORD"); },
  get GITHUB_TOKEN() { return raw("GITHUB_TOKEN"); },
  get GITHUB_REPO() { return raw("GITHUB_REPO"); },
  get KODEX_VERCEL_TOKEN() { return raw("KODEX_VERCEL_TOKEN"); },
  get KODEX_VERCEL_PROJECT_ID() { return raw("KODEX_VERCEL_PROJECT_ID"); },
  get KODEX_VERCEL_TEAM_ID() { return raw("KODEX_VERCEL_TEAM_ID"); },
  get KODEX_VERCEL_PROTECTION_BYPASS() { return raw("KODEX_VERCEL_PROTECTION_BYPASS"); },
  get STAGING_DB_URL() { return raw("STAGING_DB_URL"); },
  get STAGING_DB_ACKNOWLEDGED() { return raw("STAGING_DB_ACKNOWLEDGED") === "true"; },
  get DEFAULT_BASE_BRANCH() { return raw("DEFAULT_BASE_BRANCH") ?? "main"; },
  get PROTECTED_BRANCHES() { return raw("PROTECTED_BRANCHES") ?? ""; },
  get BRANCH_PREFIX() { return raw("BRANCH_PREFIX"); },
  get AI_WORKSPACE_DIR() { return (raw("AI_WORKSPACE_DIR") ?? "ai").replace(/^\/+|\/+$/g, ""); },
  get AI_NAME_OVERRIDE() { return raw("AI_NAME_OVERRIDE"); },
  get MIGRATIONS_DIR() { return raw("MIGRATIONS_DIR")?.replace(/^\/+|\/+$/g, ""); },
  get SCHEMA_SOURCE() { return raw("SCHEMA_SOURCE"); },
  get ALLOW_MERGE() { return raw("ALLOW_MERGE") === "true"; },
  get MAX_SELF_HEAL_ATTEMPTS() { return Number(raw("MAX_SELF_HEAL_ATTEMPTS") ?? 3) || 3; },
  get VERBOSE() { return raw("KODEX_VERBOSE") === "1"; },
};

/** `owner/repo` split from explicit override or optional GITHUB_REPO fallback, or null. */
export function repoParts(repoOverride?: string): { owner: string; repo: string } | null {
  const full = repoOverride?.trim() || env.GITHUB_REPO;
  if (!full) return null;
  const parts = full.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
  return { owner, repo };
}

/**
 * Configured secret VALUES that must never appear in any tool output.
 * Short values are excluded: redacting a 6-char string would mangle prose.
 */
export function secretPairs(): Array<[name: string, value: string]> {
  const names = [
    "MCP_AUTH_SECRET",
    "DASHBOARD_PASSWORD",
    "GITHUB_TOKEN",
    "KODEX_VERCEL_TOKEN",
    "STAGING_DB_URL",
    "KODEX_VERCEL_PROTECTION_BYPASS",
  ];
  const out: Array<[string, string]> = [];
  for (const n of names) {
    const v = process.env[n];
    if (v && v.length >= 12) out.push([n, v]);
  }
  return out;
}
