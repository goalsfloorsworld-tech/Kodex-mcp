import { LEDGER_BRANCH, SKIP_CI } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { type GH, type RepoRef, repoDefaultBranch, requireRepo } from "@/lib/github/client";
import { assertBranchAllowed, assertValidBranchName } from "@/lib/guards/branches";
import { ToolError, httpStatus, toToolError } from "@/lib/mcp/errors";

export async function resolveRefSha(gh: GH, ref: string, target?: RepoRef): Promise<string> {
  const { owner, repo } = target ?? requireRepo();
  try {
    const { data } = await gh.rest.git.getRef({ owner, repo, ref: `heads/${ref}` });
    return data.object.sha;
  } catch (e) {
    if (httpStatus(e) === 404) {
      try {
        const { data } = await gh.rest.repos.getCommit({ owner, repo, ref });
        return data.sha;
      } catch (inner) {
        throw toToolError(inner, `resolving ref "${ref}"`);
      }
    }
    throw toToolError(e, `resolving ref "${ref}"`);
  }
}

export async function branchHeadSha(gh: GH, branch: string, target?: RepoRef): Promise<string | null> {
  const { owner, repo } = target ?? requireRepo();
  try {
    const { data } = await gh.rest.git.getRef({ owner, repo, ref: `heads/${branch}` });
    return data.object.sha;
  } catch (e) {
    if (httpStatus(e) === 404) return null;
    throw toToolError(e, `reading branch "${branch}"`);
  }
}

export async function createBranch(
  gh: GH,
  args: { repo?: string; branch: string; from_ref?: string; if_exists?: "reuse" | "fail" | "reset" },
): Promise<{
  branch: string;
  created: boolean;
  from: { ref: string; sha: string };
  head_sha: string;
  compare_url: string;
}> {
  const target = requireRepo(args.repo);
  const { owner, repo } = target;
  const defaultBranch = await repoDefaultBranch(gh, target);

  const branch = assertBranchAllowed(args.branch, defaultBranch);
  const fromRef = args.from_ref?.trim() || defaultBranch || env.DEFAULT_BASE_BRANCH;
  const ifExists = args.if_exists ?? "reuse";

  const baseSha = await resolveRefSha(gh, fromRef, target);
  const existing = await branchHeadSha(gh, branch, target);

  if (existing) {
    if (ifExists === "fail") {
      throw new ToolError("CONFLICT", `Branch "${branch}" already exists.`,
        'Pass if_exists:"reuse" to continue on it, or choose a different name.');
    }
    if (ifExists === "reset") {
      const prefix = env.BRANCH_PREFIX;
      const hasPrefix = branch.includes("/");
      if (!hasPrefix || (prefix && !branch.startsWith(prefix))) {
        throw new ToolError("PROTECTED_BRANCH",
          `Refusing to reset "${branch}": reset is only allowed on prefixed working branches.`,
          "Reset discards commits. Use a '<ai_name>/<slug>' branch, or create a new branch instead.");
      }
      await gh.rest.git.updateRef({
        owner, repo, ref: `heads/${branch}`, sha: baseSha, force: true,
      });
      return {
        branch, created: false,
        from: { ref: fromRef, sha: baseSha },
        head_sha: baseSha,
        compare_url: `https://github.com/${owner}/${repo}/compare/${fromRef}...${branch}`,
      };
    }
    return {
      branch, created: false,
      from: { ref: fromRef, sha: baseSha },
      head_sha: existing,
      compare_url: `https://github.com/${owner}/${repo}/compare/${fromRef}...${branch}`,
    };
  }

  try {
    await gh.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: baseSha });
  } catch (e) {
    throw toToolError(e, `creating branch "${branch}"`);
  }

  return {
    branch, created: true,
    from: { ref: fromRef, sha: baseSha },
    head_sha: baseSha,
    compare_url: `https://github.com/${owner}/${repo}/compare/${fromRef}...${branch}`,
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * The orphan ledger branch.
 *
 * This is the ONLY place in the codebase that commits with `parents: []` and no
 * `base_tree` — the exact shape that, used anywhere else, would wipe a repo.
 * It is quarantined here deliberately: the branch name is a module constant, not
 * a parameter, so this helper cannot be aimed at anything else. lib/github/commit.ts
 * keeps its hard base_tree invariant for every normal commit.
 * ──────────────────────────────────────────────────────────────────────────── */

export async function ensureLedgerBranch(gh: GH, target?: RepoRef): Promise<void> {
  const { owner, repo } = target ?? requireRepo();

  try {
    await gh.rest.git.getRef({ owner, repo, ref: `heads/${LEDGER_BRANCH}` });
    return;
  } catch (e) {
    if (httpStatus(e) !== 404) throw toToolError(e, "checking the ledger branch");
  }

  // Non-empty root tree -> root commit with NO parents -> new ref. Touches nothing else.
  // GitHub rejects `tree: []` with 422 "Invalid tree info", so seed a tiny README.
  const tree = await gh.rest.git.createTree({
    owner,
    repo,
    tree: [
      {
        path: ".kodex/README.md",
        mode: "100644",
        type: "blob",
        content: "# Kodex Sandbox Ledger\n\nAutomated session ledgers for SQL sandbox replay.\n",
      },
    ],
  });
  const commit = await gh.rest.git.createCommit({
    owner,
    repo,
    message: `chore(kodex): initialise sandbox ledger branch ${SKIP_CI}`,
    tree: tree.data.sha,
    parents: [],
  });
  await gh.rest.git.createRef({
    owner, repo, ref: `refs/heads/${LEDGER_BRANCH}`, sha: commit.data.sha,
  });
}

/** Exported for the guard test, which asserts the constant has not drifted. */
export const __LEDGER_BRANCH = LEDGER_BRANCH;
export { assertValidBranchName };
