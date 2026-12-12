import type { McpServer } from "@modelcontextprotocol/server";
import { hitRateLimit } from "@/lib/guards/ratelimit";
import { fail } from "@/lib/mcp/respond";
import {
  commitMultipleFilesTool, createBranchTool, createOrMergePrTool,
  readFilesBatchTool, scanRepoStructureTool, searchCodeTool,
} from "@/lib/tools/github-tools";
import { getBuildLogsTool, getPreviewDeploymentTool } from "@/lib/tools/vercel-tools";
import {
  generateMigrationFileTool, inspectDbSchemaTool, testSqlQueryTool,
} from "@/lib/tools/db-tools";
import { getSetupStatusTool } from "@/lib/tools/status-tool";

/** The complete tool set. Adding one here is the only way to expose it. */
export const ALL_TOOLS = [
  scanRepoStructureTool,
  readFilesBatchTool,
  searchCodeTool,
  createBranchTool,
  commitMultipleFilesTool,
  createOrMergePrTool,
  getPreviewDeploymentTool,
  getBuildLogsTool,
  inspectDbSchemaTool,
  testSqlQueryTool,
  generateMigrationFileTool,
  getSetupStatusTool,
] as const;

export const SERVER_INSTRUCTIONS = [
  "Kodex MCP drives a safe code + database change loop on ONE repository.",
  "",
  "TYPICAL ORDER:",
  "scan_repo_structure -> read_files_batch -> create_branch -> commit_multiple_files ->",
  "get_preview_deployment -> (on ERROR) get_build_logs -> fix -> commit again.",
  "For database work: inspect_db_schema -> test_sql_query (sandbox) -> generate_migration_file.",
  "",
  "RULES:",
  "- Direct commits to protected branches (main, master, production, develop, staging, release/*)",
  "  are refused by the SERVER. Always work on your own '<ai_name>/<slug>' branch.",
  "- Never try to read .env files; the server refuses and it is never necessary.",
  "  Read .env.example instead — it lists the variable NAMES.",
  "- Batch your reads and your commits. One commit per logical change, not one per file.",
  "- Only call get_build_logs when a deployment state is ERROR.",
  "- Stop auto-fixing after 3 consecutive failed builds and report to the user.",
  "",
  "MULTI-AI WORKSPACE:",
  "Several assistants share this repository. You have exactly one workspace: 'ai/<your_name>/'.",
  "Keep ONE rolling file at 'ai/<your_name>/handoff.md' — rewrite it IN PLACE every time, never",
  "append and never create a second log. Keep it under 150 lines with these sections:",
  "Objective, Decisions, Files changed, Preview, Next steps, Open questions. Write it so a",
  "DIFFERENT assistant with no memory of this session can continue the work.",
  "Generated migrations go in 'ai/<your_name>/db/'. To pick up another assistant's work,",
  "read 'ai/<their_name>/handoff.md'. Call get_setup_status to learn your own name.",
].join("\n");

type ServerLike = Pick<McpServer, "registerTool">;

export function registerAllTools(server: ServerLike): void {
  for (const tool of ALL_TOOLS) {
    server.registerTool(
      tool.name,
      tool.config as never,
      (async (args: unknown, ctx: unknown) => {
        const limit = hitRateLimit();
        if (!limit.ok) {
          return fail("RATE_LIMITED",
            "Too many tool calls in a short window on this server instance.",
            `Wait ${limit.retryAfter}s and retry. If you are in a retry loop, stop and report to the user.`);
        }
        try {
          return await (tool.handler as (a: unknown, c: unknown) => Promise<unknown>)(args, ctx);
        } catch (e) {
          // A throw becomes an opaque JSON-RPC error the model cannot act on.
          // Everything that escapes a handler is converted here instead.
          return fail("UPSTREAM_ERROR",
            `${tool.name} failed: ${e instanceof Error ? e.message : String(e)}`,
            "Retry once. If it persists, call get_setup_status to check the server's configuration.");
        }
      }) as never,
    );
  }
}
