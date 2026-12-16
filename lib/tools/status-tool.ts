import { z } from "zod";
import { LIMITS, SECRET_PATH_PATTERNS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { getActiveToolNames, resolveRuntimeConfig } from "@/lib/config/runtime";
import { resolveMode } from "@/lib/db/mode";
import { ghClient, listPushableRepos, parseRepoRef, repoDefaultBranch } from "@/lib/github/client";
import { protectedPatterns } from "@/lib/guards/branches";
import { resolveIdentity } from "@/lib/mcp/identity";
import { failFrom, ok } from "@/lib/mcp/respond";
import { getVercelRepoProjectMap } from "@/lib/vercel/client";

export const getSetupStatusTool = {
  name: "get_setup_status",
  config: {
    title: "Get Setup Status",
    description:
      "Discover server configuration, multi-repo mode, your AI identity, and limits. Call once per session or on NOT_CONFIGURED.",
    inputSchema: z.object({
      deep: z.boolean().default(false)
        .describe("true = also make live API calls to validate tokens (slower, ~2s)."),
    }),
  },
  handler: async (args: { deep?: boolean }, ctx?: unknown) => {
    try {
      const config = resolveRuntimeConfig();
      const identity = resolveIdentity(undefined, ctx);
      const mode = resolveMode();
      const warnings: string[] = [];

      const github: Record<string, unknown> = {
        connected: config.capabilities.githubConnected,
        mode: "multi-repo",
        default_repo_fallback: env.GITHUB_REPO,
      };
      let defaultBranch: string | undefined;

      if (args.deep && config.capabilities.githubConnected) {
        try {
          const gh = ghClient();
          const pushable = await listPushableRepos(gh);
          github.accessible_repos_count = pushable.length;
          if (config.repoParts) {
            const target = parseRepoRef(config.repoParts.owner + "/" + config.repoParts.repo);
            if (target) defaultBranch = await repoDefaultBranch(gh, target);
          } else if (pushable.length === 1 && pushable[0]) {
            github.auto_selected_repo = pushable[0].full_name;
            defaultBranch = pushable[0].default_branch;
          }
          if (pushable.length === 0) {
            warnings.push("GITHUB_TOKEN is valid, but has push access to 0 repositories.");
          }
        } catch (e) {
          warnings.push(`GitHub check failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      const vercel: Record<string, unknown> = {
        connected: config.capabilities.vercelConnected,
        mode: "auto-match-by-repo",
        default_project_fallback: env.KODEX_VERCEL_PROJECT_ID,
        team_id: env.KODEX_VERCEL_TEAM_ID ? "(set)" : undefined,
      };

      if (args.deep && config.capabilities.vercelConnected) {
        try {
          const map = await getVercelRepoProjectMap();
          vercel.linked_projects_matched = map.size;
        } catch (e) {
          warnings.push(`Vercel check failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (!config.capabilities.githubConnected) {
        warnings.push("GITHUB_TOKEN is not set. GitHub tools are hidden.");
      }
      if (!config.capabilities.vercelConnected) {
        warnings.push("KODEX_VERCEL_TOKEN is not set. Preview tools are hidden; GitHub and database tools still work.");
      }

      return ok({
        server: { name: "kodex-mcp", version: "1.1.0" },
        active_tools: getActiveToolNames(config),
        ai: {
          name: identity.name,
          source: identity.source,
          workspace: identity.workspace,
          handoff: identity.handoff,
          migrations_dir: identity.dbDir,
          convention:
            `Keep exactly ONE rolling summary at ${identity.handoff} (rewrite it in place, <=150 lines) and put generated migrations in ${identity.dbDir}. Never create a second .md log.`,
        },
        github,
        vercel,
        db: {
          mode,
          available: config.capabilities.dbToolsAvailable,
          staging_configured: config.capabilities.stagingDbConfigured,
          schema_source_override: env.SCHEMA_SOURCE,
        },
        policy: {
          protected_branches: protectedPatterns(defaultBranch),
          branch_prefix: env.BRANCH_PREFIX
            ? `${env.BRANCH_PREFIX} (fixed by BRANCH_PREFIX)`
            : `${identity.branchPrefix} (derived from your AI identity)`,
          merge_enabled: env.ALLOW_MERGE,
          blocked_path_patterns: SECRET_PATH_PATTERNS.map((r) => r.source),
          allowed_env_files: [".env.example", ".env.sample", ".env.template"],
          max_self_heal_attempts: env.MAX_SELF_HEAL_ATTEMPTS,
        },
        limits: {
          files_per_read: LIMITS.BATCH_MAX_FILES,
          files_per_commit: LIMITS.COMMIT_MAX_FILES,
          max_bytes_per_file: LIMITS.FILE_MAX_BYTES,
          max_poll_seconds: LIMITS.POLL_MAX_WAIT_S,
          sql_statement_timeout_s: 10,
        },
        warnings,
      });
    } catch (e) {
      return failFrom(e, "get_setup_status");
    }
  },
};
