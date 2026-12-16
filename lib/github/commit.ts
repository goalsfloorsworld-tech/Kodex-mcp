import { LIMITS } from "@/lib/config/constants";
import { resolveRuntimeConfig } from "@/lib/config/runtime";
import { type GH, type RepoRef, pMap, repoDefaultBranch, requireRepo } from "@/lib/github/client";
import { looksBinary } from "@/lib/github/files";
import { assertBranchAllowed } from "@/lib/guards/branches";
import { assertPathAllowed } from "@/lib/guards/paths";
import { assertNoSecrets } from "@/lib/guards/secrets";
import { ToolError, httpStatus, toToolError } from "@/lib/mcp/errors";

export type PatchHunk = {
  search: string;
  replace: string;
};

export type CommitFile = {
  path: string;
  content?: string;
  operation?: "upsert" | "patch" | "delete";
  patches?: PatchHunk[];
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

/**
 * Apply ordered exact search/replace hunks to `original`.
 * Preserves the original file's EOL style (\r\n vs \n) while normalizing line
 * endings during matching. Strictly fails on 0 or >1 matches — never fuzzy-matches.
 */
export function applyPatches(
  original: string,
  patches: readonly PatchHunk[],
  path: string,
  branch: string,
): string {
  const hasCrlf = original.includes("\r\n");
  const hasBareLf = /(?:^|[^\r])\n/.test(original);
  const preserveCrlf = hasCrlf && !hasBareLf;

  let current = original.replace(/\r\n/g, "\n");

  for (let i = 0; i < patches.length; i++) {
    const hunk = patches[i]!;
    const needle = hunk.search.replace(/\r\n/g, "\n");
    const replacement = hunk.replace.replace(/\r\n/g, "\n");

    const first = current.indexOf(needle);
    if (first === -1) {
      throw new ToolError(
        "CONFLICT",
        `Patch hunk #${i + 1} search block not found in "${path}".`,
        `Call read_files_batch on "${path}" at branch "${branch}" and supply exact lines.`,
      );
    }

    let count = 1;
    let cursor = first + 1;
    while (true) {
      const next = current.indexOf(needle, cursor);
      if (next === -1) break;
      count++;
      cursor = next + 1;
    }

    if (count > 1) {
      throw new ToolError(
        "VALIDATION",
        `Patch hunk #${i + 1} matched ${count} locations in "${path}".`,
        "Include more surrounding context lines in 'search' so the match is unique.",
      );
    }

    current = current.slice(0, first) + replacement + current.slice(first + needle.length);
  }

  const finalContent = preserveCrlf ? current.replace(/\n/g, "\r\n") : current;
  const finalBytes = Buffer.byteLength(finalContent, "utf8");
  if (finalBytes > LIMITS.COMMIT_MAX_FILE_BYTES) {
    throw new ToolError(
      "BUDGET_EXCEEDED",
      `"${path}" after patching is ${finalBytes} bytes, over the ${LIMITS.COMMIT_MAX_FILE_BYTES}-byte limit.`,
      "Split large files or keep generated assets out of git.",
    );
  }
  return finalContent;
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

  const seen = new Map<string, "upsert" | "patch" | "delete">();
  const secretCandidates: Array<{ path: string; content?: string }> = [];
  let total = 0;

  for (const f of files) {
    const p = assertPathAllowed(f.path, { forWrite: true });
    const op = f.operation ?? "upsert";
    const prev = seen.get(p);

    if (prev !== undefined) {
      if (prev === "patch" || op === "patch") {
        throw new ToolError(
          "VALIDATION",
          `Duplicate path "${p}" cannot be combined with operation:"patch".`,
          "Combine all hunks for the same file into a single entry's patches array.",
        );
      }
      warnings.push(`"${p}" appears more than once; the last entry wins and the earlier one was discarded.`);
    }
    seen.set(p, op);

    if (op === "upsert") {
      if (f.patches !== undefined) {
        throw new ToolError("VALIDATION", `"${f.path}" cannot supply 'patches' with operation:"upsert".`,
          'Set operation:"patch" when supplying patches, or omit patches.');
      }
      if (typeof f.content !== "string") {
        throw new ToolError("VALIDATION", `"${f.path}" has no content.`,
          'Supply `content` for an upsert, or set operation:"delete" / "patch".');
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
      if (f.encoding !== "base64") {
        secretCandidates.push({ path: f.path, content: f.content });
      }
    } else if (op === "patch") {
      if (typeof f.content === "string") {
        throw new ToolError(
          "VALIDATION",
          `"${f.path}" cannot supply both 'content' and operation:"patch".`,
          'Omit content when using operation:"patch" and supply patches instead.',
        );
      }
      if (f.encoding === "base64") {
        throw new ToolError(
          "VALIDATION",
          `Binary/base64 files cannot use operation:"patch" ("${f.path}").`,
          'Use operation:"upsert" with encoding:"base64".',
        );
      }
      if (!Array.isArray(f.patches) || f.patches.length === 0 || f.patches.length > 20) {
        throw new ToolError(
          "VALIDATION",
          `"${f.path}" with operation:"patch" requires 1 to 20 non-empty patches.`,
          "Provide patches: [{ search, replace }].",
        );
      }
      for (let i = 0; i < f.patches.length; i++) {
        const h = f.patches[i]!;
        if (!h.search || typeof h.search !== "string" || typeof h.replace !== "string") {
          throw new ToolError(
            "VALIDATION",
            `Patch hunk #${i + 1} on "${f.path}" must have a non-empty 'search' string and a 'replace' string.`,
          );
        }
        total += Buffer.byteLength(h.replace, "utf8");
        secretCandidates.push({ path: f.path, content: h.replace });
      }
    } else if (f.patches !== undefined) {
      throw new ToolError("VALIDATION", `"${f.path}" cannot supply 'patches' with operation:"delete".`);
    }
  }

  if (total > LIMITS.COMMIT_MAX_TOTAL_BYTES) {
    throw new ToolError("BUDGET_EXCEEDED",
      `Commit is ${total} bytes, over the ${LIMITS.COMMIT_MAX_TOTAL_BYTES}-byte limit.`,
      "Split the change into several commits.");
  }

  // Content secret-scan refuses the WHOLE commit — a partial write would be worse.
  assertNoSecrets(secretCandidates);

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

async function fetchFileTextForPatch(
  gh: GH,
  target: RepoRef,
  path: string,
  headSha: string,
  branch: string,
): Promise<string> {
  const { owner, repo } = target;
  const res = await gh.rest.repos.getContent({ owner, repo, path, ref: headSha }).catch((e) => {
    if (httpStatus(e) === 404) {
      throw new ToolError(
        "NOT_FOUND",
        `Cannot patch missing file "${path}" on branch "${branch}".`,
        'Use operation:"upsert" to create a new file.',
      );
    }
    throw toToolError(e, `reading "${path}" for patch`);
  });

  const data = res.data as unknown;
  if (Array.isArray(data)) {
    throw new ToolError("VALIDATION", `"${path}" is a directory, not a file.`);
  }
  const file = data as { type?: string; sha?: string; size?: number; content?: string; encoding?: string };
  if (file.type !== "file") {
    throw new ToolError("VALIDATION", `"${path}" has unsupported entry type "${file.type}".`);
  }
  if ((file.size ?? 0) > LIMITS.COMMIT_MAX_FILE_BYTES) {
    throw new ToolError(
      "VALIDATION",
      `"${path}" is ${file.size} bytes, exceeding the ${LIMITS.COMMIT_MAX_FILE_BYTES}-byte patch limit.`,
    );
  }

  let buf: Buffer;
  if (file.content && file.encoding === "base64") {
    buf = Buffer.from(file.content, "base64");
  } else if (file.sha) {
    const blob = await gh.rest.git.getBlob({ owner, repo, file_sha: file.sha });
    buf = Buffer.from(blob.data.content, "base64");
  } else {
    throw new ToolError("UPSTREAM_ERROR", `Could not read content of "${path}" for patching.`);
  }

  if (buf.byteLength > LIMITS.COMMIT_MAX_FILE_BYTES) {
    throw new ToolError(
      "VALIDATION",
      `"${path}" is ${buf.byteLength} bytes, exceeding the ${LIMITS.COMMIT_MAX_FILE_BYTES}-byte patch limit.`,
    );
  }
  if (looksBinary(path, buf)) {
    throw new ToolError(
      "VALIDATION",
      `Cannot patch binary file "${path}".`,
      'Use operation:"upsert" with encoding:"base64" instead.',
    );
  }
  return buf.toString("utf8");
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

  // De-duplicate (last-wins for upsert/delete; patches were guaranteed unique above).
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

    // 2. Resolve any `operation: "patch"` files against `head` BEFORE creating blobs.
    const patchEntries = files.filter((f) => f.operation === "patch");
    const patchedByPath = new Map<string, CommitFile>();

    if (patchEntries.length > 0) {
      const settledPatches = await pMap(patchEntries, async (f) => {
        const original = await fetchFileTextForPatch(gh, target, f.path, head, branch);
        const updated = applyPatches(original, f.patches!, f.path, branch);
        return { path: f.path, content: updated, mode: f.mode ?? ("100644" as const) };
      }, 6);

      const resolvedPatches: Array<{ path: string; content: string; mode: "100644" | "100755" }> = [];
      for (const r of settledPatches) {
        if (r.status === "rejected") {
          if (r.reason instanceof ToolError) throw r.reason;
          throw toToolError(r.reason, "applying patch");
        }
        resolvedPatches.push(r.value);
      }

      // Scan full reconstructed file contents in case a secret was assembled across a hunk boundary.
      assertNoSecrets(resolvedPatches.map((r) => ({ path: r.path, content: r.content })));

      for (const r of resolvedPatches) {
        patchedByPath.set(r.path, {
          path: r.path,
          content: r.content,
          operation: "upsert",
          encoding: "utf-8",
          mode: r.mode,
        });
      }
    }

    // 3. Blobs, in parallel.
    const upserts = files
      .filter((f) => (f.operation ?? "upsert") !== "delete")
      .map((f) => (f.operation === "patch" ? patchedByPath.get(f.path)! : f));
    const deletes = files.filter((f) => f.operation === "delete");

    const blobResults = await pMap(upserts, async (f) => {
      const { data } = await gh.rest.git.createBlob({
        owner, repo,
        content: f.content ?? "",
        encoding: f.encoding === "base64" ? "base64" : "utf-8",
      });
      return { path: f.path, sha: data.sha, mode: f.mode ?? ("100644" as const), bytes: Buffer.byteLength(f.content ?? "", "utf8") };
    }, 6);

    const blobs: Array<{ path: string; sha: string; mode: "100644" | "100755"; bytes: number }> = [];
    for (let i = 0; i < blobResults.length; i++) {
      const r = blobResults[i]!;
      if (r.status === "rejected") throw toToolError(r.reason, `uploading blob for "${upserts[i]!.path}"`);
      blobs.push(r.value);
    }

    // 4. No-op detection: an empty commit triggers a pointless build and burns a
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

    // 5. Tree. `sha: null` is the delete mechanism and must be null, not omitted.
    const tree = [
      ...blobs.map((b) => ({ path: b.path, mode: b.mode, type: "blob" as const, sha: b.sha })),
      ...deletes.map((f) => ({
        path: f.path, mode: (f.mode ?? "100644") as "100644" | "100755",
        type: "blob" as const, sha: null,
      })),
    ];

    const newTree = await gh.rest.git.createTree({
      owner, repo, base_tree: baseTreeSha,
      tree: tree as unknown as Array<{ path: string; mode: "100644"; type: "blob"; sha: string }>,
    });

    // 6. Commit.
    const commit = await gh.rest.git.createCommit({
      owner, repo, message: args.message, tree: newTree.data.sha, parents: [head],
    });

    // 7. Move the ref. Nothing above this line is observable.
    await gh.rest.git.updateRef({
      owner, repo, ref: `heads/${branch}`, sha: commit.data.sha, force: false,
    });

    const blobBytes = new Map(blobs.map((b) => [b.path, b.bytes]));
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
        bytes: f.operation === "delete" ? undefined : blobBytes.get(f.path),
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
