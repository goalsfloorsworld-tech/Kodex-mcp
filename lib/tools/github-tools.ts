import { z } from "zod";
import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { createBranch } from "@/lib/github/branch";
import { ghClient, resolveTargetRepo } from "@/lib/github/client";
import { commitMultipleFiles } from "@/lib/github/commit";
import { readFilesBatch } from "@/lib/github/files";
import { createOrMergePr } from "@/lib/github/pr";
import { createRepo, listRepos } from "@/lib/github/repos";
import { searchCode } from "@/lib/github/search";
import { scanRepoStructure } from "@/lib/github/tree";
import { isProtectedBranch } from "@/lib/guards/branches";
import { applyBranchPrefix, isBareProtectedName, resolveIdentity } from "@/lib/mcp/identity";
import { fail, failFrom, ok } from "@/lib/mcp/respond";

const repoField = z.string().optional().describe("Target repo 'owner/name'. Call list_repos first if unsure.");

export const listReposTool = {
  name: "list_repos",
  config: {
    title: "List Repositories",
    description:
      "List GitHub repos with push access, auto-matched against linked Vercel projects. Call first when working across multiple repos.",
    inputSchema: z.object({
      include_vercel: z.boolean().default(true).describe("Auto-match Vercel projects when KODEX_VERCEL_TOKEN is set."),
    }),
  },
  handler: async (args: { include_vercel?: boolean }) => {
    try {
      return ok(await listRepos(ghClient(), args));
    } catch (e) {
      return failFrom(e, "list_repos");
    }
  },
};

export const createRepoTool = {
  name: "create_repo",
  config: {
    title: "Create Repository",
    description:
      "Create a new GitHub repo (with initial commit) and optionally link a new Vercel project. Never deletes repos.",
    inputSchema: z.object({
      name: z.string().min(1).max(100).regex(/^[a-zA-Z0-9._-]+$/, "Use letters, digits, '.', '_' or '-'."),
      description: z.string().max(350).optional(),
      private: z.boolean().default(true),
      auto_init: z.boolean().default(true).describe("Create initial README + default branch so branch/commit tools work immediately."),
      link_vercel: z.boolean().default(false).describe("Also create & link a Vercel project (if KODEX_VERCEL_TOKEN is set)."),
      framework: z.string().max(40).optional().describe("Optional Vercel framework preset, e.g. 'nextjs', 'vite', 'astro'."),
    }),
  },
  handler: async (args: {
    name: string; description?: string; private?: boolean;
    auto_init?: boolean; link_vercel?: boolean; framework?: string;
  }) => {
    try {
      return ok(await createRepo(ghClient(), args));
    } catch (e) {
      return failFrom(e, "create_repo");
    }
  },
};

export const scanRepoStructureTool = {
  name: "scan_repo_structure",
  config: {
    title: "Scan Repo Structure",
    description:
      "Map a repository in one call. Prunes node_modules, build output and lockfiles; always shows ai/ and schema dirs.",
    inputSchema: z.object({
      repo: repoField,
      path: z.string().default("").describe("Subdirectory to scan. Empty = repo root."),
      ref: z.string().optional().describe("Branch, tag or SHA. Defaults to the default branch."),
      max_depth: z.number().int().min(1).max(12).default(6),
      include_sizes: z.boolean().default(false).describe("Byte sizes; ~15% more tokens."),
      filter: z.string().optional().describe("Glob, e.g. '**/*.ts' or 'supabase/**'."),
    }),
  },
  handler: async (args: {
    repo?: string; path?: string; ref?: string; max_depth?: number; include_sizes?: boolean; filter?: string;
  }) => {
    try {
      const gh = ghClient();
      const target = await resolveTargetRepo(args.repo, gh);
      const result = await scanRepoStructure(gh, { ...args, repo: target.fullName });
      return ok({ repo: target.fullName, ...result });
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
      "Read up to 20 files in ONE call. Always batch. .env.example is readable; .env and key files are blocked.",
    inputSchema: z.object({
      repo: repoField,
      paths: z.array(z.string()).min(1).max(LIMITS.BATCH_MAX_FILES)
        .describe("Repo-relative paths. Batch everything you need in ONE call."),
      ref: z.string().optional().describe("Branch/tag/SHA. Use your working branch after committing."),
      max_bytes_per_file: z.number().int().min(500).max(200_000).default(LIMITS.FILE_MAX_BYTES),
      line_range: z.record(z.string(), z.tuple([z.number().int(), z.number().int()])).optional()
        .describe("Per-path [start,end], e.g. {'app/page.tsx':[40,120]}. 1-indexed, inclusive."),
      include_line_numbers: z.boolean().default(true).describe("Prefix lines with 'N→'."),
    }),
  },
  handler: async (args: {
    repo?: string; paths: string[]; ref?: string; max_bytes_per_file?: number;
    line_range?: Record<string, [number, number]>; include_line_numbers?: boolean;
  }) => {
    try {
      const gh = ghClient();
      const target = await resolveTargetRepo(args.repo, gh);
      return ok({ repo: target.fullName, ...await readFilesBatch(gh, { ...args, repo: target.fullName }) });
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
      "Find where a symbol, route or table name lives. Falls back to a local scan if GitHub's index is unavailable.",
    inputSchema: z.object({
      repo: repoField,
      query: z.string().min(2).describe("Literal text, e.g. 'createServerClient'."),
      path_filter: z.string().optional().describe("Restrict to a directory, e.g. 'app/api'."),
      extension: z.string().optional().describe("Extension without dot, e.g. 'ts'."),
      max_results: z.number().int().min(1).max(LIMITS.SEARCH_MAX_RESULTS).default(15),
      context_lines: z.number().int().min(0).max(5).default(2),
      ref: z.string().optional().describe("Branch for fallback scan; GitHub indexes default branch only."),
    }),
  },
  handler: async (args: {
    repo?: string; query: string; path_filter?: string; extension?: string;
    max_results?: number; context_lines?: number; ref?: string;
  }) => {
    try {
      const gh = ghClient();
      const target = await resolveTargetRepo(args.repo, gh);
      return ok({ repo: target.fullName, ...await searchCode(gh, { ...args, repo: target.fullName }) });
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
      "Open a safe working branch. Bare slugs get '<ai_name>/' prefix ('add-billing' -> 'claude/add-billing') so AIs never collide.",
    inputSchema: z.object({
      repo: repoField,
      branch: z.string().min(1).max(200)
        .describe("Name or slug. Without a '<prefix>/' it becomes '<ai_name>/<slug>'."),
      ai_name: z.string().max(32).optional().describe("Override detected AI identity."),
      from_ref: z.string().optional().describe("Base branch or SHA. Defaults to repo default branch."),
      if_exists: z.enum(["reuse", "fail", "reset"]).default("reuse")
        .describe("reuse = continue; fail = error; reset = force-move (DESTROYS commits)."),
    }),
  },
  handler: async (
    args: { repo?: string; branch: string; ai_name?: string; from_ref?: string; if_exists?: "reuse" | "fail" | "reset" },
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

      const gh = ghClient();
      const target = await resolveTargetRepo(args.repo, gh);
      const branch = applyBranchPrefix(args.branch, identity);
      const result = await createBranch(gh, { ...args, repo: target.fullName, branch });
      return ok({
        repo: target.fullName,
        ...result,
        ai_name: identity.name,
        workspace: identity.workspace,
        next_step: `Commit your changes to '${result.branch}' in '${target.fullName}' with commit_multiple_files, and keep your rolling summary at ${identity.handoff}.`,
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
      "Write N files in ONE atomic Git commit. Refuses protected branches, CI workflows, and secret material.",
    inputSchema: z.object({
      repo: repoField,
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
        .describe("Optimistic lock: refuse if branch moved past this SHA."),
      ai_name: z.string().max(32).optional().describe("Override detected AI identity."),
    }),
  },
  handler: async (
    args: {
      repo?: string; branch: string; message: string; expected_head_sha?: string; ai_name?: string;
      files: Array<{ path: string; content?: string; operation?: "upsert" | "delete"; encoding?: "utf-8" | "base64"; mode?: "100644" | "100755" }>;
    },
    ctx?: unknown,
  ) => {
    try {
      const identity = resolveIdentity(args.ai_name, ctx);
      const gh = ghClient();
      const target = await resolveTargetRepo(args.repo, gh);
      const result = await commitMultipleFiles(gh, { ...args, repo: target.fullName }, {
        aiName: identity.name,
        workspaceRoot: env.AI_WORKSPACE_DIR,
      });
      return ok({ repo: target.fullName, ...result, ai_name: identity.name } as unknown as Record<string, unknown>);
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
      "Open, update, read or merge a pull request. Merging requires ALLOW_MERGE=true; by default the human merges.",
    inputSchema: z.object({
      repo: repoField,
      action: z.enum(["create", "update", "merge", "get"]).default("create"),
      branch: z.string().describe("Head branch (your working branch)."),
      base: z.string().optional().describe("Defaults to repo default branch."),
      title: z.string().max(200).optional(),
      body: z.string().max(60_000).optional()
        .describe("Markdown: what changed, preview URL, migration SQL in a <details> block."),
      draft: z.boolean().default(false),
      pr_number: z.number().int().optional().describe("For update/merge/get when branch is ambiguous."),
      merge_method: z.enum(["squash", "merge", "rebase"]).default("squash"),
      delete_branch_after_merge: z.boolean().default(true),
    }),
  },
  handler: async (args: {
    repo?: string; action?: "create" | "update" | "merge" | "get"; branch: string; base?: string;
    title?: string; body?: string; draft?: boolean; pr_number?: number;
    merge_method?: "squash" | "merge" | "rebase"; delete_branch_after_merge?: boolean;
  }) => {
    try {
      const gh = ghClient();
      const target = await resolveTargetRepo(args.repo, gh);
      return ok({ repo: target.fullName, ...await createOrMergePr(gh, { ...args, repo: target.fullName }) } as unknown as Record<string, unknown>);
    } catch (e) {
      return failFrom(e, "create_or_merge_pr");
    }
  },
};
