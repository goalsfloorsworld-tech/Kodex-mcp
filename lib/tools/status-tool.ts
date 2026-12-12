import { z } from "zod";
import { LIMITS, SECRET_PATH_PATTERNS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { resolveMode } from "@/lib/db/mode";
import { ghClient, repoDefaultBranch } from "@/lib/github/client";
import { protectedPatterns } from "@/lib/guards/branches";
import { resolveIdentity } from "@/lib/mcp/identity";
import { failFrom, ok } from "@/lib/mcp/respond";
import { vercelConfigured } from "@/lib/vercel/client";

export const getSetupStatusTool = {
  name: "get_setup_status",
  config: {
    title: "Get Setup Status",
    description:
      "Discover this server's configuration, your own AI identity and workspace, and the operating limits. Call once at the start of a session, or whenever a tool returns NOT_CONFIGURED.",
    inputSchema: z.object({
      deep: z.boolean().default(false)
        .describe("true = also make live API calls to validate tokens (slower, ~2s)."),
    }),
  },
  handler: async (args: { deep?: boolean }, ctx?: unknown) => {
    try {
      const identity = resolveIdentity(undefined, ctx);
      const mode = resolveMode();
      const warnings: string[] = [];

      let repo: Record<string, unknown> = { full_name: env.GITHUB_REPO, configured: Boolean(env.GITHUB_REPO) };
      let defaultBranch: string | undefined;

      if (args.deep && env.GITHUB_TOKEN && env.GITHUB_REPO) {
        try {
          const gh = ghClient();
          defaultBranch = await repoDefaultBranch(gh);
          const [owner, name] = env.GITHUB_REPO.split("/");
          const { data } = await gh.rest.repos.get({ owner: owner!, repo: name! });
          repo = {
            full_name: data.full_name,
            default_branch: data.default_branch,
            private: data.private,
            permissions: {
              contents: data.permissions?.push ? "write" : "read",
              pull_requests: data.permissions?.push ? "write" : "read",
            },
          };
          if (!data.permissions?.push) {
            warnings.push("The GitHub token has read-only access; commits will fail. Set Contents to Read and write.");
          }
        } catch (e) {
          warnings.push(`GitHub check failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (!vercelConfigured()) {
        warnings.push("VERCEL_TOKEN is not set. Preview tools are unavailable; GitHub and database tools still work.");
      }

      return ok({
        server: { name: "kodex-mcp", version: "1.0.0" },
        ai: {
          name: identity.name,
          source: identity.source,
          workspace: identity.workspace,
          handoff: identity.handoff,
          migrations_dir: identity.dbDir,
          convention:
            `Keep exactly ONE rolling summary at ${identity.handoff} (rewrite it in place, <=150 lines) and put generated migrations in ${identity.dbDir}. Never create a second .md log.`,
        },
        repo,
        vercel: {
          configured: vercelConfigured(),
          project_id: env.VERCEL_PROJECT_ID,
          team_id: env.VERCEL_TEAM_ID ? "(set)" : undefined,
        },
        db: {
          mode,
          staging_configured: Boolean(env.STAGING_DB_URL),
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
