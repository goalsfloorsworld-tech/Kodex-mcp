import { z } from "zod";
import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { ghClient } from "@/lib/github/client";
import { createBranch } from "@/lib/github/branch";
import { commitMultipleFiles } from "@/lib/github/commit";
import { readFilesBatch } from "@/lib/github/files";
import { createOrMergePr } from "@/lib/github/pr";
import { searchCode } from "@/lib/github/search";
import { scanRepoStructure } from "@/lib/github/tree";
import { applyBranchPrefix, isBareProtectedName, resolveIdentity } from "@/lib/mcp/identity";
import { isProtectedBranch } from "@/lib/guards/branches";
import { fail, failFrom, ok } from "@/lib/mcp/respond";

export const scanRepoStructureTool = {
  name: "scan_repo_structure",
  config: {
    title: "Scan Repo Structure",
    description:
      "Map the repository in one call. Call this FIRST on any task. Prunes node_modules, build output and lockfiles; always shows ai/ and schema directories.",
    inputSchema: z.object({
      path: z.string().default("").describe("Subdirectory to scan. Empty = repo root."),
      ref: z.string().optional().describe("Branch, tag or SHA. Defaults to the default branch."),
      max_depth: z.number().int().min(1).max(12).default(6),
      include_sizes: z.boolean().default(false).describe("Byte sizes; ~15% more tokens."),
      filter: z.string().optional().describe("Glob, e.g. '**/*.ts' or 'supabase/**'."),
    }),
  },
  handler: async (args: {
    path?: string; ref?: string; max_depth?: number; include_sizes?: boolean; filter?: string;
  }) => {
    try {
      const result = await scanRepoStructure(ghClient(), args);
      return ok({ repo: env.GITHUB_REPO, ...result });
    } catch (e) {
      return failFrom(e, "scan_repo_structure");
    }
  },
};

export const readFilesBatchTool = {
  name: "read_files_batch",
  config: {
    title: "Read Files (batch)",
    description:
      "Read up to 20 files in ONE call so you can reason across them. Always batch. .env.example is readable; .env and key files are blocked.",
    inputSchema: z.object({
      paths: z.array(z.string()).min(1).max(LIMITS.BATCH_MAX_FILES)
        .describe("Repo-relative paths. Batch everything you need in ONE call."),
      ref: z.string().optional().describe("Branch/tag/SHA. Use your working branch after committing."),
      max_bytes_per_file: z.number().int().min(500).max(200_000).default(LIMITS.FILE_MAX_BYTES),
      line_range: z.record(z.string(), z.tuple([z.number().int(), z.number().int()])).optional()
        .describe("Per-path [start,end], e.g. {'app/page.tsx':[40,120]}. 1-indexed, inclusive."),
      include_line_numbers: z.boolean().default(true).describe("Prefix lines with 'N→' so you can cite lines."),
    }),
  },
  handler: async (args: {
    paths: string[]; ref?: string; max_bytes_per_file?: number;
    line_range?: Record<string, [number, number]>; include_line_numbers?: boolean;
  }) => {
    try {
      return ok(await readFilesBatch(ghClient(), args) as unknown as Record<string, unknown>);
    } catch (e) {
      return failFrom(e, "read_files_batch");
    }
  },
};

export const searchCodeTool = {
  name: "search_code",
  config: {
    title: "Search Code",
    description:
      "Find where a symbol, string, route or table name lives. Cheaper than scanning and reading. Falls back to a local scan if GitHub's index is unavailable.",
    inputSchema: z.object({
      query: z.string().min(2).describe("Literal text, e.g. 'createServerClient'."),
      path_filter: z.string().optional().describe("Restrict to a directory, e.g. 'app/api'."),
      extension: z.string().optional().describe("Extension without the dot, e.g. 'ts'."),
      max_results: z.number().int().min(1).max(LIMITS.SEARCH_MAX_RESULTS).default(15),
      context_lines: z.number().int().min(0).max(5).default(2),
      ref: z.string().optional().describe("Branch for the fallback scan; GitHub indexes only the default branch."),
    }),
  },
  handler: async (args: {
    query: string; path_filter?: string; extension?: string;
    max_results?: number; context_lines?: number; ref?: string;
  }) => {
    try {
      return ok(await searchCode(ghClient(), args) as unknown as Record<string, unknown>);
    } catch (e) {
      return failFrom(e, "search_code");
    }
  },
};

export const createBranchTool = {
  name: "create_branch",
  config: {
    title: "Create Branch",
    description:
      "Open a safe working branch. ALWAYS the first write operation. A bare slug gets your own '<ai_name>/' prefix ('add-billing' -> 'claude/add-billing') so several AIs never collide.",
    inputSchema: z.object({
      branch: z.string().min(1).max(200)
        .describe("Name or slug. Without a '<prefix>/' it becomes '<ai_name>/<slug>'."),
      ai_name: z.string().max(32).optional().describe("Override the detected AI identity."),
      from_ref: z.string().optional().describe("Base branch or SHA. Defaults to DEFAULT_BASE_BRANCH."),
      if_exists: z.enum(["reuse", "fail", "reset"]).default("reuse")
        .describe("reuse = continue (normal); fail = error; reset = force-move (DESTROYS commits)."),
    }),
  },
  handler: async (
    args: { branch: string; ai_name?: string; from_ref?: string; if_exists?: "reuse" | "fail" | "reset" },
    ctx?: unknown,
  ) => {
    try {
      const identity = resolveIdentity(args.ai_name, ctx);

      // Guards first, client second: a protected-branch refusal must read as
      // PROTECTED_BRANCH whether or not a GitHub token happens to be set.
      if (isBareProtectedName(args.branch, (b) => isProtectedBranch(b))) {
        return fail(
          "PROTECTED_BRANCH",
          `"${args.branch.trim()}" is a protected branch. Kodex never writes to it.`,
          `Pass a slug instead, e.g. "add-billing" — it becomes "${identity.branchPrefix}add-billing".`,
        );
      }

      const branch = applyBranchPrefix(args.branch, identity);
      const result = await createBranch(ghClient(), { ...args, branch });
      return ok({
        ...result,
        ai_name: identity.name,
        workspace: identity.workspace,
        next_step: `Commit your changes to '${result.branch}' with commit_multiple_files, and keep your rolling summary at ${identity.handoff}.`,
      });
    } catch (e) {
      return failFrom(e, "create_branch");
    }
  },
};

export const commitMultipleFilesTool = {
  name: "commit_multiple_files",
  config: {
    title: "Commit Multiple Files",
    description:
      "Write N files (create/update/delete) as ONE atomic Git commit. Batch all your edits: one commit per logical change, not one per file. Refuses protected branches and files containing secrets.",
    inputSchema: z.object({
      branch: z.string().describe("Target branch. MUST NOT be a protected branch."),
      message: z.string().min(3).max(500).describe("First line <= 72 chars, imperative mood."),
      files: z.array(z.object({
        path: z.string().describe("Repo-relative path; parent dirs are created."),
        content: z.string().optional().describe("FULL new content (replace, not patch). Omit for delete."),
        operation: z.enum(["upsert", "delete"]).default("upsert"),
        encoding: z.enum(["utf-8", "base64"]).default("utf-8").describe("base64 for binary files only."),
        mode: z.enum(["100644", "100755"]).default("100644").describe("100755 for executables."),
      })).min(1).max(LIMITS.COMMIT_MAX_FILES),
      expected_head_sha: z.string().optional()
        .describe("Optimistic lock: refuse if the branch moved past this SHA."),
      ai_name: z.string().max(32).optional().describe("Override the detected AI identity."),
    }),
  },
  handler: async (
    args: {
      branch: string; message: string; expected_head_sha?: string; ai_name?: string;
      files: Array<{ path: string; content?: string; operation?: "upsert" | "delete"; encoding?: "utf-8" | "base64"; mode?: "100644" | "100755" }>;
    },
    ctx?: unknown,
  ) => {
    try {
      const identity = resolveIdentity(args.ai_name, ctx);
      const result = await commitMultipleFiles(ghClient(), args, {
        aiName: identity.name,
        workspaceRoot: env.AI_WORKSPACE_DIR,
      });
      return ok({ ...result, ai_name: identity.name } as unknown as Record<string, unknown>);
    } catch (e) {
      return failFrom(e, "commit_multiple_files");
    }
  },
};

export const createOrMergePrTool = {
  name: "create_or_merge_pr",
  config: {
    title: "Create or Merge PR",
    description:
      "Open the pull request for review, update its body, or merge it. Merging requires ALLOW_MERGE=true; by default the human merges. 'create' is idempotent.",
    inputSchema: z.object({
      action: z.enum(["create", "update", "merge", "get"]).default("create"),
      branch: z.string().describe("Head branch (your working branch)."),
      base: z.string().optional().describe("Defaults to DEFAULT_BASE_BRANCH."),
      title: z.string().max(200).optional(),
      body: z.string().max(60_000).optional()
        .describe("Markdown: what changed, the preview URL, migration SQL in a <details> block."),
      draft: z.boolean().default(false),
      pr_number: z.number().int().optional().describe("For update/merge/get when the branch is ambiguous."),
      merge_method: z.enum(["squash", "merge", "rebase"]).default("squash"),
      delete_branch_after_merge: z.boolean().default(true),
    }),
  },
  handler: async (args: {
    action?: "create" | "update" | "merge" | "get"; branch: string; base?: string;
    title?: string; body?: string; draft?: boolean; pr_number?: number;
    merge_method?: "squash" | "merge" | "rebase"; delete_branch_after_merge?: boolean;
  }) => {
    try {
      return ok(await createOrMergePr(ghClient(), args) as unknown as Record<string, unknown>);
    } catch (e) {
      return failFrom(e, "create_or_merge_pr");
    }
  },
};
