import { LIMITS } from "@/lib/config/constants";
import { resolveRuntimeConfig } from "@/lib/config/runtime";
import { type GH, type RepoRef, pMap, repoDefaultBranch, requireRepo } from "@/lib/github/client";
import { assertBranchAllowed } from "@/lib/guards/branches";
import { assertPathAllowed } from "@/lib/guards/paths";
import { assertNoSecrets } from "@/lib/guards/secrets";
import { ToolError, httpStatus, toToolError } from "@/lib/mcp/errors";

export type CommitFile = {
  path: string;
  content?: string;
  operation?: "upsert" | "delete";
  encoding?: "utf-8" | "base64";
  mode?: "100644" | "100755";
};

export type CommitResult = {
  branch: string;
  commit_sha: string;
  short_sha: string;
  commit_url: string;
  parent_sha: string;
  no_op?: boolean;
  files_written: Array<{ path: string; operation: string; bytes?: number }>;
  warnings?: string[];
  next_step: string;
};

/**
 * HARD INVARIANT.
 *
 * A tree created without `base_tree` contains ONLY the listed files — which
 * means it deletes every other file in the repository. This is the single most
 * destructive mistake available in the Git Data API, so it is checked here and
 * nowhere else is allowed to skip it. (The one legitimate parentless/base-tree-less
 * commit, orphan-ledger initialisation, lives in lib/github/branch.ts.)
 */
function assertBaseTree(baseTreeSha: string | undefined): asserts baseTreeSha is string {
  if (!baseTreeSha || typeof baseTreeSha !== "string" || baseTreeSha.length < 7) {
    throw new ToolError(
      "UPSTREAM_ERROR",
      "Refusing to create a tree without base_tree — this would delete every file in the repository.",
      "This is an internal safety check. Retry the commit; if it persists, open an issue.",
    );
  }
}

export function validateCommitFiles(files: readonly CommitFile[]): string[] {
  const warnings: string[] = [];

  if (files.length === 0) {
    throw new ToolError("VALIDATION", "No files supplied.", "Pass at least one file.");
  }
  if (files.length > LIMITS.COMMIT_MAX_FILES) {
    throw new ToolError("BUDGET_EXCEEDED",
      `${files.length} files exceeds the ${LIMITS.COMMIT_MAX_FILES}-file limit for one commit.`,
      "Split the change into several commits on the same branch.");
  }

  const seen = new Map<string, number>();
  let total = 0;

  for (const f of files) {
    const p = assertPathAllowed(f.path, { forWrite: true });
    const prev = seen.get(p);
    if (prev !== undefined) {
      warnings.push(`"${p}" appears more than once; the last entry wins and the earlier one was discarded.`);
    }
    seen.set(p, 1);

    const op = f.operation ?? "upsert";
    if (op === "upsert") {
      if (typeof f.content !== "string") {
        throw new ToolError("VALIDATION", `"${f.path}" has no content.`,
          'Supply `content` for an upsert, or set operation:"delete".');
      }
      const bytes = f.encoding === "base64"
        ? Math.floor((f.content.length * 3) / 4)
        : Buffer.byteLength(f.content, "utf8");
      if (bytes > LIMITS.COMMIT_MAX_FILE_BYTES) {
        throw new ToolError("BUDGET_EXCEEDED",
          `"${f.path}" is ${bytes} bytes, over the ${LIMITS.COMMIT_MAX_FILE_BYTES}-byte per-file limit.`,
          "Large assets belong in object storage, not in a generated commit.");
      }
      total += bytes;
    }
  }

  if (total > LIMITS.COMMIT_MAX_TOTAL_BYTES) {
    throw new ToolError("BUDGET_EXCEEDED",
      `Commit is ${total} bytes, over the ${LIMITS.COMMIT_MAX_TOTAL_BYTES}-byte limit.`,
      "Split the change into several commits.");
  }

  // Content secret-scan refuses the WHOLE commit — a partial write would be worse.
  assertNoSecrets(files.filter((f) => (f.operation ?? "upsert") === "upsert" && f.encoding !== "base64")
    .map((f) => ({ path: f.path, content: f.content })));

  return warnings;
}

/** Warnings only: the `ai/` convention is guidance, not a wall. */
export function aiWorkspaceWarnings(files: readonly CommitFile[], aiName: string, workspaceRoot: string): string[] {
  const out: string[] = [];
  const mine = `${workspaceRoot}/${aiName}/`;

  for (const f of files) {
    const p = f.path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!p.startsWith(`${workspaceRoot}/`)) continue;

    const m = /^[^/]+\/([^/]+)\//.exec(p);
    const owner = m?.[1];
    if (owner && owner !== aiName) {
      out.push(`"${p}" is inside another assistant's workspace (${workspaceRoot}/${owner}/). Prefer writing only to ${mine}.`);
      continue;
    }
    if (p.startsWith(mine) && p.endsWith(".md") && !p.endsWith("/handoff.md")) {
      out.push(`"${p}" is a second note file. The convention is ONE rolling ${mine}handoff.md — fold this content into it instead of creating new .md files.`);
    }
  }
  return out;
}

export async function commitMultipleFiles(
  gh: GH,
  args: {
    repo?: string;
    branch: string;
    message: string;
    files: CommitFile[];
    expected_head_sha?: string;
  },
  opts: { aiName?: string; workspaceRoot?: string; vercelConnected?: boolean } = {},
): Promise<CommitResult> {
  const target = requireRepo(args.repo);
  const { owner, repo } = target;
  const defaultBranch = await repoDefaultBranch(gh, target);
  const branch = assertBranchAllowed(args.branch, defaultBranch);

  const warnings = validateCommitFiles(args.files);
  if (opts.aiName && opts.workspaceRoot) {
    warnings.push(...aiWorkspaceWarnings(args.files, opts.aiName, opts.workspaceRoot));
  }

  // De-duplicate, last-wins, before any network work.
  const byPath = new Map<string, CommitFile>();
  for (const f of args.files) byPath.set(assertPathAllowed(f.path, { forWrite: true }), f);
  const files = [...byPath.entries()].map(([path, f]) => ({ ...f, path }));

  const attempt = async (retrying: boolean): Promise<CommitResult> => {
    // 0. Current head, with the optimistic lock.
    const ref = await gh.rest.git.getRef({ owner, repo, ref: `heads/${branch}` }).catch((e) => {
      if (httpStatus(e) === 404) {
        throw new ToolError("NOT_FOUND", `Branch "${branch}" does not exist.`,
          "Call create_branch first.");
      }
      if (httpStatus(e) === 409) {
        throw new ToolError("NOT_FOUND", "This repository has no commits yet.",
          "Push an initial commit to the repository before using Kodex.");
      }
      throw toToolError(e, `reading branch "${branch}"`);
    });
    const head = ref.data.object.sha;

    if (!retrying && args.expected_head_sha && head !== args.expected_head_sha) {
      throw new ToolError("CONFLICT",
        `Branch "${branch}" moved: expected ${args.expected_head_sha.slice(0, 7)}, found ${head.slice(0, 7)}.`,
        "Re-read the files with read_files_batch at this ref, re-apply your edits, and commit again.");
    }

    // 1. Base tree.
    const base = await gh.rest.git.getCommit({ owner, repo, commit_sha: head });
    const baseTreeSha = base.data.tree?.sha;
    assertBaseTree(baseTreeSha);

    // 2. Blobs, in parallel.
    const upserts = files.filter((f) => (f.operation ?? "upsert") === "upsert");
    const deletes = files.filter((f) => f.operation === "delete");

    const blobResults = await pMap(upserts, async (f) => {
      const { data } = await gh.rest.git.createBlob({
        owner, repo,
        content: f.content ?? "",
        encoding: f.encoding === "base64" ? "base64" : "utf-8",
      });
      return { path: f.path, sha: data.sha, mode: f.mode ?? ("100644" as const) };
    }, 6);

    const blobs: Array<{ path: string; sha: string; mode: "100644" | "100755" }> = [];
    for (let i = 0; i < blobResults.length; i++) {
      const r = blobResults[i]!;
      if (r.status === "rejected") throw toToolError(r.reason, `uploading blob for "${upserts[i]!.path}"`);
      blobs.push(r.value as { path: string; sha: string; mode: "100644" | "100755" });
    }

    // 3. No-op detection: an empty commit triggers a pointless build and burns a
    //    self-heal attempt on a change that did nothing.
    if (deletes.length === 0 && (await isNoOp(gh, target, baseTreeSha, blobs))) {
      return {
        branch, commit_sha: head, short_sha: head.slice(0, 7),
        commit_url: `https://github.com/${owner}/${repo}/commit/${head}`,
        parent_sha: head,
        no_op: true,
        files_written: [],
        warnings: [...warnings, "No file content changed; no commit was created and no build was triggered."],
        next_step: "The working tree already matches what you sent. Read the current files before editing again.",
      };
    }

    // 4. Tree. `sha: null` is the delete mechanism and must be null, not omitted.
    const tree = [
      ...blobs.map((b) => ({ path: b.path, mode: b.mode, type: "blob" as const, sha: b.sha })),
      ...deletes.map((f) => ({
        path: f.path, mode: (f.mode ?? "100644") as "100644" | "100755",
        type: "blob" as const, sha: null,
      })),
    ];

    // `sha: null` is how the Git Data API deletes a path. Octokit's generated
    // types omit the null branch, so the array is widened here rather than
    // dropping the delete capability.
    const newTree = await gh.rest.git.createTree({
      owner, repo, base_tree: baseTreeSha,
      tree: tree as unknown as Array<{ path: string; mode: "100644"; type: "blob"; sha: string }>,
    });

    // 5. Commit.
    const commit = await gh.rest.git.createCommit({
      owner, repo, message: args.message, tree: newTree.data.sha, parents: [head],
    });

    // 6. Move the ref. Nothing above this line is observable.
    await gh.rest.git.updateRef({
      owner, repo, ref: `heads/${branch}`, sha: commit.data.sha, force: false,
    });

    const vercelConnected = opts.vercelConnected ?? resolveRuntimeConfig().capabilities.vercelConnected;
    return {
      branch,
      commit_sha: commit.data.sha,
      short_sha: commit.data.sha.slice(0, 7),
      commit_url: `https://github.com/${owner}/${repo}/commit/${commit.data.sha}`,
      parent_sha: head,
      files_written: files.map((f) => ({
        path: f.path,
        operation: f.operation ?? "upsert",
        bytes: f.content ? Buffer.byteLength(f.content, "utf8") : undefined,
      })),
      warnings: warnings.length ? warnings : undefined,
      next_step: vercelConnected
        ? `Call get_preview_deployment with repo='${target.fullName}' and commit_sha='${commit.data.sha}' to watch the Vercel build.`
        : `Open or update a pull request with create_or_merge_pr for repo='${target.fullName}' and branch='${branch}' when your changes are ready.`,
    };
  };

  try {
    return await attempt(false);
  } catch (e) {
    // Non-fast-forward: the branch moved between step 0 and step 6. Blob SHAs are
    // content-addressed, so re-running is cheap.
    const status = httpStatus(e);
    const msg = e instanceof Error ? e.message : "";
    if (status === 422 && /fast forward|not a fast/i.test(msg)) {
      return await attempt(true);
    }
    if (e instanceof ToolError) throw e;
    throw toToolError(e, `committing to "${branch}"`);
  }
}

/** True when every upserted blob already matches the base tree at that path. */
async function isNoOp(
  gh: GH,
  target: RepoRef,
  baseTreeSha: string,
  blobs: ReadonlyArray<{ path: string; sha: string }>,
): Promise<boolean> {
  if (blobs.length === 0) return true;
  const { owner, repo } = target;
  try {
    const { data } = await gh.rest.git.getTree({
      owner, repo, tree_sha: baseTreeSha, recursive: "1",
    });
    const existing = new Map<string, string>();
    for (const t of data.tree ?? []) {
      if (t.path && t.sha) existing.set(t.path, t.sha);
    }
    return blobs.every((b) => existing.get(b.path) === b.sha);
  } catch {
    return false; // When in doubt, commit.
  }
}
