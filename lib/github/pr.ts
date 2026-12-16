import { env } from "@/lib/config/env";
import { type GH, type RepoRef, repoDefaultBranch, requireRepo } from "@/lib/github/client";
import { assertBranchAllowed, assertValidBranchName } from "@/lib/guards/branches";
import { ToolError, httpStatus, toToolError } from "@/lib/mcp/errors";

export type PrAction = "create" | "update" | "merge" | "get";

export type PrPayload = {
  action: PrAction;
  existing?: boolean;
  pr: {
    number: number;
    url: string;
    state: string;
    draft: boolean;
    head: string;
    base: string;
    mergeable: boolean | null;
    mergeable_state?: string;
    changed_files?: number;
    additions?: number;
    deletions?: number;
    merged?: boolean;
  };
  next_step: string;
};

async function findOpenPr(gh: GH, target: RepoRef, head: string) {
  const { owner, repo } = target;
  const { data } = await gh.rest.pulls.list({
    owner, repo, state: "open", head: `${owner}:${head}`, per_page: 5,
  });
  return data[0];
}

export async function createOrMergePr(
  gh: GH,
  args: {
    repo?: string;
    action?: PrAction;
    branch: string;
    base?: string;
    title?: string;
    body?: string;
    draft?: boolean;
    pr_number?: number;
    merge_method?: "squash" | "merge" | "rebase";
    delete_branch_after_merge?: boolean;
  },
): Promise<PrPayload> {
  const target = requireRepo(args.repo);
  const { owner, repo } = target;
  const action = args.action ?? "create";
  const defaultBranch = await repoDefaultBranch(gh, target);

  // The HEAD branch must never be protected; the BASE normally is.
  const head = assertBranchAllowed(args.branch, defaultBranch);
  const base = assertValidBranchName(args.base?.trim() || defaultBranch || env.DEFAULT_BASE_BRANCH);

  if (base === head) {
    throw new ToolError("VALIDATION", "Base and head are the same branch.",
      "Open the PR against your default branch, e.g. main.");
  }

  const shape = (pr: {
    number: number; html_url: string; state: string; draft?: boolean;
    head: { ref: string }; base: { ref: string };
    mergeable?: boolean | null; mergeable_state?: string;
    changed_files?: number; additions?: number; deletions?: number; merged?: boolean;
  }) => ({
    number: pr.number,
    url: pr.html_url,
    state: pr.state,
    draft: Boolean(pr.draft),
    head: pr.head.ref,
    base: pr.base.ref,
    mergeable: pr.mergeable ?? null,
    mergeable_state: pr.mergeable_state,
    changed_files: pr.changed_files,
    additions: pr.additions,
    deletions: pr.deletions,
    merged: pr.merged,
  });

  const resolveNumber = async (): Promise<number> => {
    if (args.pr_number) return args.pr_number;
    const found = await findOpenPr(gh, target, head);
    if (!found) {
      throw new ToolError("NOT_FOUND", `No open pull request found for "${head}".`,
        'Call create_or_merge_pr with action:"create" first, or pass pr_number.');
    }
    return found.number;
  };

  if (action === "get") {
    const number = await resolveNumber();
    const { data } = await gh.rest.pulls.get({ owner, repo, pull_number: number });
    return { action, pr: shape(data), next_step: "Share this PR URL with the user for review." };
  }

  if (action === "create") {
    const existing = await findOpenPr(gh, target, head);
    if (existing) {
      const { data } = await gh.rest.pulls.get({ owner, repo, pull_number: existing.number });
      return {
        action, existing: true, pr: shape(data),
        next_step: 'A pull request already exists for this branch. Use action:"update" to refresh its title or body.',
      };
    }
    try {
      const { data } = await gh.rest.pulls.create({
        owner, repo, head, base,
        title: args.title?.trim() || `${head}: changes from Kodex`,
        body: args.body ?? "",
        draft: args.draft ?? false,
      });
      return {
        action, existing: false, pr: shape(data),
        next_step: "Share this PR URL with the user for review. Do not merge without explicit approval.",
      };
    } catch (e) {
      if (httpStatus(e) === 422) {
        throw new ToolError("CONFLICT",
          `GitHub refused to open the pull request: ${e instanceof Error ? e.message : ""}`,
          "Usually this means the branch has no commits different from the base, or a PR already exists.");
      }
      throw toToolError(e, "creating the pull request");
    }
  }

  if (action === "update") {
    const number = await resolveNumber();
    const { data } = await gh.rest.pulls.update({
      owner, repo, pull_number: number,
      ...(args.title ? { title: args.title } : {}),
      ...(args.body !== undefined ? { body: args.body } : {}),
      ...(args.draft !== undefined ? {} : {}),
    });
    return { action, pr: shape(data), next_step: "The pull request body is updated." };
  }

  // merge
  if (!env.ALLOW_MERGE) {
    throw new ToolError("NOT_CONFIGURED",
      "Merging is disabled on this Kodex deployment (ALLOW_MERGE is not 'true').",
      "Give the user the PR URL and let them merge on GitHub. To enable autonomous merges, set ALLOW_MERGE=true and redeploy.");
  }

  const number = await resolveNumber();
  const { data: pr } = await gh.rest.pulls.get({ owner, repo, pull_number: number });

  if (pr.merged) {
    return { action, pr: shape(pr), next_step: "This pull request is already merged." };
  }
  if (pr.mergeable === false || ["dirty", "blocked", "behind"].includes(pr.mergeable_state ?? "")) {
    throw new ToolError("CONFLICT",
      `Pull request #${number} is not mergeable (state: ${pr.mergeable_state}).`,
      pr.mergeable_state === "dirty"
        ? "Resolve the merge conflicts on the branch and retry."
        : "Branch protection or a required check is blocking the merge. The user must resolve it on GitHub.");
  }

  try {
    await gh.rest.pulls.merge({
      owner, repo, pull_number: number, merge_method: args.merge_method ?? "squash",
    });
  } catch (e) {
    throw toToolError(e, `merging pull request #${number}`);
  }

  if (args.delete_branch_after_merge !== false) {
    await gh.rest.git.deleteRef({ owner, repo, ref: `heads/${head}` }).catch(() => undefined);
  }

  const { data: after } = await gh.rest.pulls.get({ owner, repo, pull_number: number });
  return {
    action, pr: shape(after),
    next_step: "Merged. If this change included a migration, remind the user to run it in the Supabase SQL Editor now.",
  };
}
