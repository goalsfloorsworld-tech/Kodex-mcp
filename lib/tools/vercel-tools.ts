import { z } from "zod";
import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { failedDeploymentsOnBranch, watchPreviewDeployment } from "@/lib/vercel/deployments";
import { getBuildLogs } from "@/lib/vercel/logs";
import { ToolError } from "@/lib/mcp/errors";
import { failFrom, ok } from "@/lib/mcp/respond";

export const getPreviewDeploymentTool = {
  name: "get_preview_deployment",
  config: {
    title: "Get Preview Deployment",
    description:
      "Find and watch the Vercel preview build for a commit, and return its live URL. Call right after commit_multiple_files, then again while BUILDING.",
    inputSchema: z.object({
      commit_sha: z.string().optional().describe("From commit_multiple_files. Most precise; prefer this."),
      branch: z.string().optional().describe("Used only when commit_sha is omitted."),
      wait_seconds: z.number().int().min(0).max(LIMITS.POLL_MAX_WAIT_S).default(45)
        .describe("Server-side wait. 0 = snapshot. Capped at 120s; if still building, call again."),
    }),
  },
  handler: async (args: { commit_sha?: string; branch?: string; wait_seconds?: number }) => {
    try {
      if (!args.commit_sha && !args.branch) {
        throw new ToolError("VALIDATION", "Pass commit_sha (preferred) or branch.",
          "Use the commit_sha returned by commit_multiple_files.");
      }
      return ok(await watchPreviewDeployment(args));
    } catch (e) {
      return failFrom(e, "get_preview_deployment");
    }
  },
};

export const getBuildLogsTool = {
  name: "get_build_logs",
  config: {
    title: "Get Build Logs",
    description:
      "Pull the ACTIONABLE part of a failed build log: a structured {file, line, message} plus a classification saying whether it is fixable in code at all. Only call this on state ERROR.",
    inputSchema: z.object({
      deployment_id: z.string().describe("From get_preview_deployment."),
      mode: z.enum(["errors", "tail", "full"]).default("errors")
        .describe("errors = ranked extraction (cheapest); tail = last N lines; full = everything."),
      max_lines: z.number().int().min(10).max(300).default(LIMITS.LOG_MAX_LINES),
      branch: z.string().optional().describe("Pass your branch to get the consecutive-failure count."),
    }),
  },
  handler: async (args: {
    deployment_id: string; mode?: "errors" | "tail" | "full"; max_lines?: number; branch?: string;
  }) => {
    try {
      const deadline = Date.now() + 25_000;
      const payload = await getBuildLogs({ ...args, deadline });

      if (args.branch) {
        const failures = await failedDeploymentsOnBranch(args.branch, deadline);
        payload.branch_failed_deployments = failures;
        if (failures >= env.MAX_SELF_HEAL_ATTEMPTS) {
          payload.attempt_hint =
            `This branch has ${failures} failed builds, at or over the configured limit of ${env.MAX_SELF_HEAL_ATTEMPTS}. STOP auto-fixing and report to the user: repeated failures usually mean a missing environment variable, a missing dependency, or a wrong assumption about the codebase — not a typo.`;
        }
      }
      return ok(payload);
    } catch (e) {
      return failFrom(e, "get_build_logs");
    }
  },
};
