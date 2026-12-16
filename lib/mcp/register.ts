import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type RuntimeConfig, getActiveToolNames, resolveRuntimeConfig } from "@/lib/config/runtime";
import { hitRateLimit } from "@/lib/guards/ratelimit";
import { estimateTokens } from "@/lib/mcp/budget";
import { fail } from "@/lib/mcp/respond";
import {
  generateMigrationFileTool, inspectDbSchemaTool, testSqlQueryTool,
} from "@/lib/tools/db-tools";
import {
  commitMultipleFilesTool, createBranchTool, createOrMergePrTool,
  createRepoTool, getCiChecksTool, listReposTool, mergePrTool, readAiHandoffsTool, readFilesBatchTool,
  scanRepoStructureTool, searchCodeTool,
} from "@/lib/tools/github-tools";
import { getSetupStatusTool } from "@/lib/tools/status-tool";
import {
  getBuildLogsTool, getPreviewDeploymentTool, getRuntimeLogsTool, inspectPreviewUrlTool,
} from "@/lib/tools/vercel-tools";

/** The complete tool set (19 tools). Adding one here is the only way to expose it. */
export const ALL_TOOLS = [
  listReposTool,
  createRepoTool,
  scanRepoStructureTool,
  readFilesBatchTool,
  searchCodeTool,
  createBranchTool,
  commitMultipleFilesTool,
  createOrMergePrTool,
  mergePrTool,
  readAiHandoffsTool,
  getCiChecksTool,
  getPreviewDeploymentTool,
  getBuildLogsTool,
  inspectPreviewUrlTool,
  getRuntimeLogsTool,
  inspectDbSchemaTool,
  testSqlQueryTool,
  generateMigrationFileTool,
  getSetupStatusTool,
] as const;

export type RegisteredTool = (typeof ALL_TOOLS)[number];

/** Return only the tools for integrations that are currently connected. */
export function getActiveTools(config: RuntimeConfig = resolveRuntimeConfig()): RegisteredTool[] {
  const allowed = new Set(getActiveToolNames(config));
  return ALL_TOOLS.filter((t) => allowed.has(t.name));
}

export function buildServerInstructions(config: RuntimeConfig): string {
  const { githubConnected, vercelConnected, dbToolsAvailable, allowMerge } = config.capabilities;
  const lines: string[] = [
    "Kodex MCP drives a safe multi-repo code + database change loop.",
    "",
  ];

  if (githubConnected || dbToolsAvailable) {
    lines.push("TYPICAL ORDER:");
    if (githubConnected) {
      lines.push(
        "Call list_repos first when working across multiple repos (or create_repo to start from scratch),",
        "then pass repo='owner/name' to subsequent tools.",
      );
    }
    if (githubConnected && vercelConnected) {
      lines.push(
        "scan_repo_structure -> read_files_batch -> create_branch -> commit_multiple_files ->",
        "get_preview_deployment -> (on ERROR) get_build_logs -> (on READY) inspect_preview_url / get_ci_checks ->",
        "(on 500) get_runtime_logs -> fix -> commit again.",
      );
    } else if (githubConnected) {
      lines.push(
        "scan_repo_structure -> read_files_batch -> create_branch -> commit_multiple_files ->",
        "get_ci_checks -> create_or_merge_pr.",
      );
    }
    if (dbToolsAvailable) {
      lines.push("For database work: inspect_db_schema -> test_sql_query (sandbox) -> generate_migration_file.");
    }
    lines.push("");
  }

  lines.push("RULES:");
  if (githubConnected) {
    lines.push(
      "- Direct commits to protected branches (main, master, production, develop, staging, release/*)",
      "  are refused by the SERVER. Always work on your own '<ai_name>/<slug>' branch.",
      "- Never try to read .env files; the server refuses and it is never necessary.",
      "  Read .env.example instead — it lists the variable NAMES.",
      "- Batch your reads and commits. Use operation:'patch' on commit_multiple_files for targeted edits to large files.",
    );
    if (allowMerge) {
      lines.push(
        "- merge_pr verifies CI & preview gates and returns a /merge human approval link; never expect a silent merge.",
      );
    }
  } else {
    lines.push("- Call get_setup_status to inspect which integrations are currently connected.");
  }

  if (vercelConnected) {
    lines.push(
      "- Only call get_build_logs when a deployment state is ERROR.",
      "- Stop auto-fixing after 3 consecutive failed builds and report to the user.",
    );
  }

  if (githubConnected) {
    lines.push(
      "",
      "MULTI-AI WORKSPACE:",
      "Each assistant keeps ONE workspace per repo at 'ai/<your_name>/'.",
      "Call read_ai_handoffs to resume another AI's work. Rewrite 'ai/<your_name>/handoff.md'",
      "IN PLACE (<=150 lines: Objective, Decisions, Files changed, Preview, Next steps, Open questions).",
      "Migrations go in 'ai/<your_name>/db/'. Call get_setup_status for your name.",
    );
  }

  return lines.join("\n");
}

/** Full-capability instructions baseline (used by the schema/instruction token budget test). */
export const SERVER_INSTRUCTIONS = buildServerInstructions({
  repoParts: null,
  capabilities: {
    mcpAuthConfigured: true,
    dashboardAuthConfigured: true,
    githubConnected: true,
    vercelConnected: true,
    stagingDbConfigured: false,
    dbToolsAvailable: true,
    allowMerge: true,
  },
});

export type RegisterOptions = {
  requestOrigin?: string;
};

type ServerLike = Pick<McpServer, "registerTool">;

function registerToolList(
  server: ServerLike,
  tools: readonly RegisteredTool[],
  opts?: RegisterOptions,
): void {
  for (const tool of tools) {
    const cfg = tool.config as {
      title?: string;
      description?: string;
      inputSchema?: unknown;
      annotations?: Record<string, unknown>;
    };
    server.registerTool(
      tool.name,
      {
        title: cfg.title,
        description: cfg.description,
        inputSchema: cfg.inputSchema,
        ...(cfg.annotations ? { annotations: cfg.annotations } : {}),
      } as never,
      (async (args: unknown, ctx: unknown) => {
        const limit = hitRateLimit();
        if (!limit.ok) {
          return fail("RATE_LIMITED",
            "Too many tool calls in a short window on this server instance.",
            `Wait ${limit.retryAfter}s and retry. If you are in a retry loop, stop and report to the user.`);
        }
        try {
          return await (tool.handler as (a: unknown, c: unknown, m?: RegisterOptions) => Promise<unknown>)(args, ctx, opts);
        } catch (e) {
          return fail("UPSTREAM_ERROR",
            `${tool.name} failed: ${e instanceof Error ? e.message : String(e)}`,
            "Retry once. If it persists, call get_setup_status to check the server's configuration.");
        }
      }) as never,
    );
  }
}

/** Dynamically register only the tools enabled by `config`. */
export function registerTools(
  server: ServerLike,
  config: RuntimeConfig = resolveRuntimeConfig(),
  opts?: RegisterOptions,
): RegisteredTool[] {
  const tools = getActiveTools(config);
  registerToolList(server, tools, opts);
  return tools;
}

/** Register every tool unconditionally (used in unit tests). */
export function registerAllTools(server: ServerLike): void {
  registerToolList(server, ALL_TOOLS);
}

/** Estimate combined JSON-schema token cost for the given active tool list. */
export function estimateToolsTokens(tools: readonly RegisteredTool[]): number {
  let total = 0;
  for (const t of tools) {
    const cfg = t.config as { title: string; description: string; inputSchema: z.ZodType };
    const json = z.toJSONSchema(cfg.inputSchema, { io: "input" });
    total += estimateTokens(JSON.stringify({ name: t.name, title: cfg.title, description: cfg.description, inputSchema: json }));
  }
  return total;
}
