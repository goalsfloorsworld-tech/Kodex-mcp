import { z } from "zod";
import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { ToolError } from "@/lib/mcp/errors";
import { failFrom, ok } from "@/lib/mcp/respond";
import { failedDeploymentsOnBranch, watchPreviewDeployment } from "@/lib/vercel/deployments";
import { getBuildLogs } from "@/lib/vercel/logs";
import { inspectPreviewUrl } from "@/lib/vercel/preview-inspect";
import { getRuntimeLogs } from "@/lib/vercel/runtime-logs";

export const getPreviewDeploymentTool = {
  name: "get_preview_deployment",
  config: {
    title: "Get Preview Deployment",
    description:
      "Find and watch the Vercel preview build for a commit, and return its live URL. Auto-matches the repo's Vercel project.",
    inputSchema: z.object({
      repo: z.string().optional().describe("Target repo 'owner/name' to auto-match its Vercel project."),
      commit_sha: z.string().optional().describe("From commit_multiple_files. Most precise; prefer this."),
      branch: z.string().optional().describe("Used only when commit_sha is omitted."),
      wait_seconds: z.number().int().min(0).max(LIMITS.POLL_MAX_WAIT_S).default(45)
        .describe("Server-side wait. 0 = snapshot. Capped at 120s; if still building, call again."),
    }),
  },
  handler: async (args: { repo?: string; commit_sha?: string; branch?: string; wait_seconds?: number }) => {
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
      "Pull the ACTIONABLE part of a failed build log ({file, line, message} + fixability). Only call on state ERROR.",
    inputSchema: z.object({
      repo: z.string().optional().describe("Target repo 'owner/name' for branch failure-count tracking."),
      deployment_id: z.string().describe("From get_preview_deployment."),
      mode: z.enum(["errors", "tail", "full"]).default("errors")
        .describe("errors = ranked extraction (cheapest); tail = last N lines; full = everything."),
      max_lines: z.number().int().min(10).max(300).default(LIMITS.LOG_MAX_LINES),
      branch: z.string().optional().describe("Pass your branch to get the consecutive-failure count."),
    }),
  },
  handler: async (args: {
    repo?: string; deployment_id: string; mode?: "errors" | "tail" | "full"; max_lines?: number; branch?: string;
  }) => {
    try {
      const deadline = Date.now() + 25_000;
      const payload = await getBuildLogs({ ...args, deadline });

      if (args.branch) {
        const failures = await failedDeploymentsOnBranch(args.branch, deadline, { repo: args.repo });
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

export const inspectPreviewUrlTool = {
  name: "inspect_preview_url",
  config: {
    title: "Inspect Preview URL",
    description:
      "Check HTTP status, redirects, latency, and SSR/Next.js error boundaries across routes on the repo's verified Vercel preview deployment.",
    inputSchema: z.object({
      repo: z.string().optional().describe("Target repo 'owner/name'."),
      deployment_id: z.string().optional().describe("From get_preview_deployment; verified against repo's project."),
      commit_sha: z.string().optional(),
      branch: z.string().optional(),
      routes: z.array(z.string().min(1).max(200)).min(1).max(8).default(["/"])
        .describe("Relative '/' routes to check (max 8)."),
      method: z.enum(["GET", "HEAD"]).default("GET"),
    }),
  },
  handler: async (args: {
    repo?: string;
    deployment_id?: string;
    commit_sha?: string;
    branch?: string;
    routes?: string[];
    method?: "GET" | "HEAD";
  }) => {
    try {
      return ok(await inspectPreviewUrl(args));
    } catch (e) {
      return failFrom(e, "inspect_preview_url");
    }
  },
};

export const getRuntimeLogsTool = {
  name: "get_runtime_logs",
  config: {
    title: "Get Runtime Logs",
    description:
      "Stream recent serverless/edge runtime error logs from a Vercel preview deployment (Hobby retains ~1h). Trigger routes via inspect_preview_url first if empty.",
    inputSchema: z.object({
      repo: z.string().optional().describe("Target repo 'owner/name'."),
      deployment_id: z.string().optional().describe("From get_preview_deployment; auto-resolved if omitted."),
      commit_sha: z.string().optional(),
      branch: z.string().optional(),
      level: z.enum(["error", "all"]).default("error"),
      since_minutes: z.number().int().min(1).max(60).default(15),
      path_filter: z.string().max(200).optional(),
      max_entries: z.number().int().min(1).max(100).default(30),
    }),
  },
  handler: async (args: {
    repo?: string;
    deployment_id?: string;
    commit_sha?: string;
    branch?: string;
    level?: "error" | "all";
    since_minutes?: number;
    path_filter?: string;
    max_entries?: number;
  }) => {
    try {
      return ok(await getRuntimeLogs(args));
    } catch (e) {
      return failFrom(e, "get_runtime_logs");
    }
  },
};
