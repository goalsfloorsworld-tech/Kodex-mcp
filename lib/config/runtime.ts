import { env, repoParts } from "@/lib/config/env";

export const MIN_MCP_AUTH_SECRET_LEN = 32;
export const MIN_DASHBOARD_PASSWORD_LEN = 8;

export type IntegrationCapabilities = {
  mcpAuthConfigured: boolean;
  dashboardAuthConfigured: boolean;
  githubConnected: boolean;
  vercelConnected: boolean;
  stagingDbConfigured: boolean;
  dbToolsAvailable: boolean;
  allowMerge: boolean;
};

/**
 * Resolved per-request capability and configuration boundary.
 *
 * GITHUB_REPO and KODEX_VERCEL_PROJECT_ID are optional fallback defaults only;
 * multi-repo discovery and Vercel project auto-matching work whenever
 * GITHUB_TOKEN / KODEX_VERCEL_TOKEN are set.
 */
export type RuntimeConfig = {
  mcpAuthSecret?: string;
  dashboardPassword?: string;
  githubToken?: string;
  githubRepo?: string;
  repoParts: { owner: string; repo: string } | null;
  vercelToken?: string;
  vercelProjectId?: string;
  vercelTeamId?: string;
  stagingDbUrl?: string;
  capabilities: IntegrationCapabilities;
};

export function resolveRuntimeConfig(): RuntimeConfig {
  const mcpAuthSecret = env.MCP_AUTH_SECRET;
  const dashboardPassword = env.DASHBOARD_PASSWORD;
  const githubToken = env.GITHUB_TOKEN;
  const githubRepo = env.GITHUB_REPO;
  const parts = repoParts();
  const vercelToken = env.KODEX_VERCEL_TOKEN;
  const vercelProjectId = env.KODEX_VERCEL_PROJECT_ID;
  const vercelTeamId = env.KODEX_VERCEL_TEAM_ID;
  const stagingDbUrl = env.STAGING_DB_URL;

  const mcpAuthConfigured = Boolean(mcpAuthSecret && mcpAuthSecret.length >= MIN_MCP_AUTH_SECRET_LEN);
  const dashboardAuthConfigured = Boolean(dashboardPassword && dashboardPassword.length >= MIN_DASHBOARD_PASSWORD_LEN);
  const githubConnected = Boolean(githubToken);
  const vercelConnected = Boolean(vercelToken);
  const stagingDbConfigured = Boolean(stagingDbUrl);
  const dbToolsAvailable = githubConnected || stagingDbConfigured;
  const allowMerge = env.ALLOW_MERGE;

  return {
    mcpAuthSecret,
    dashboardPassword,
    githubToken,
    githubRepo,
    repoParts: parts,
    vercelToken,
    vercelProjectId,
    vercelTeamId,
    stagingDbUrl,
    capabilities: {
      mcpAuthConfigured,
      dashboardAuthConfigured,
      githubConnected,
      vercelConnected,
      stagingDbConfigured,
      dbToolsAvailable,
      allowMerge,
    },
  };
}

export const TOOL_GROUPS = {
  github: [
    "list_repos",
    "create_repo",
    "scan_repo_structure",
    "read_files_batch",
    "search_code",
    "create_branch",
    "commit_multiple_files",
    "create_or_merge_pr",
    "read_ai_handoffs",
    "get_ci_checks",
  ],
  merge: [
    "merge_pr",
  ],
  vercel: [
    "get_preview_deployment",
    "get_build_logs",
    "inspect_preview_url",
    "get_runtime_logs",
  ],
  db: [
    "inspect_db_schema",
    "test_sql_query",
    "generate_migration_file",
  ],
  status: [
    "get_setup_status",
  ],
} as const;

/** Tool names exposed on `tools/list` for the given resolved capabilities. */
export function getActiveToolNames(config: RuntimeConfig): string[] {
  const names: string[] = [];
  if (config.capabilities.githubConnected) names.push(...TOOL_GROUPS.github);
  if (config.capabilities.githubConnected && config.capabilities.allowMerge) names.push(...TOOL_GROUPS.merge);
  if (config.capabilities.vercelConnected) names.push(...TOOL_GROUPS.vercel);
  if (config.capabilities.dbToolsAvailable) names.push(...TOOL_GROUPS.db);
  names.push(...TOOL_GROUPS.status);
  return names;
}
