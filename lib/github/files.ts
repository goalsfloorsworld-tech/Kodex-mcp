import { BINARY_EXT, LIMITS } from "@/lib/config/constants";
import { type GH, pMap, requireRepo } from "@/lib/github/client";
import { assertPathAllowed } from "@/lib/guards/paths";
import { isTestFixturePath } from "@/lib/guards/redact";
import { middleTruncate, numberLines } from "@/lib/mcp/budget";
import { ToolError, httpStatus, isToolError } from "@/lib/mcp/errors";

export type ReadFile = {
  path: string;
  sha?: string;
  lines?: number;
  bytes?: number;
  truncated?: boolean;
  omitted_lines?: number;
  skipped?: string;
  content: string | null;
};

export function looksBinary(path: string, buf: Buffer): boolean {
  const ext = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1).toLowerCase() : "";
  if (BINARY_EXT.has(ext)) return true;
  const probe = buf.subarray(0, 8192);
  return probe.includes(0);
}

export async function readFilesBatch(
  gh: GH,
  args: {
    repo?: string;
    paths: string[];
    ref?: string;
    max_bytes_per_file?: number;
    line_range?: Record<string, [number, number]>;
    include_line_numbers?: boolean;
  },
): Promise<{
  ref: string;
  files: ReadFile[];
  errors: Array<{ path: string; error: string; message?: string }>;
  blocked: Array<{ path: string; error: string; message: string }>;
  warnings?: string[];
  total_bytes: number;
}> {
  const { owner, repo } = requireRepo(args.repo);
  const maxBytes = Math.min(args.max_bytes_per_file ?? LIMITS.FILE_MAX_BYTES, 200_000);
  const numbered = args.include_line_numbers !== false;

  const blocked: Array<{ path: string; error: string; message: string }> = [];
  const allowed: string[] = [];

  // Guards run BEFORE any network call.
  for (const p of args.paths) {
    try {
      allowed.push(assertPathAllowed(p));
    } catch (e) {
      if (isToolError(e)) blocked.push({ path: p, error: e.code, message: e.message });
      else blocked.push({ path: p, error: "BLOCKED_PATH", message: String(e) });
    }
  }

  const ref = args.ref?.trim() || undefined;
  const errors: Array<{ path: string; error: string; message?: string }> = [];
  const files: ReadFile[] = [];
  let totalBytes = 0;

  const settled = await pMap(allowed, async (path) => {
    const res = await gh.rest.repos.getContent({
      owner, repo, path, ...(ref ? { ref } : {}),
    });
    return { path, data: res.data };
  }, 8);

  for (let i = 0; i < settled.length; i++) {
    const result = settled[i]!;
    const path = allowed[i]!;

    if (result.status === "rejected") {
      const status = httpStatus(result.reason);
      errors.push({
        path,
        error: status === 404 ? "NOT_FOUND" : "UPSTREAM_ERROR",
        message: status === 404 ? undefined : String(
          result.reason instanceof Error ? result.reason.message : result.reason,
        ),
      });
      continue;
    }

    const data = result.value.data as unknown;
    if (Array.isArray(data)) {
      errors.push({ path, error: "VALIDATION", message: "This path is a directory, not a file." });
      continue;
    }
    const file = data as { type?: string; sha?: string; size?: number; content?: string; encoding?: string };
    if (file.type !== "file") {
      errors.push({ path, error: "VALIDATION", message: `Unsupported entry type "${file.type}".` });
      continue;
    }

    let buf: Buffer;
    if (file.content && file.encoding === "base64") {
      buf = Buffer.from(file.content, "base64");
    } else if (file.sha) {
      // Files over ~1MB come back without inline content; fall back to the blob API.
      if ((file.size ?? 0) > maxBytes * 4) {
        files.push({
          path, sha: file.sha, bytes: file.size,
          skipped: "too_large", content: null,
        });
        continue;
      }
      try {
        const blob = await gh.rest.git.getBlob({ owner, repo, file_sha: file.sha });
        buf = Buffer.from(blob.data.content, "base64");
      } catch {
        errors.push({ path, error: "UPSTREAM_ERROR", message: "Could not fetch blob content." });
        continue;
      }
    } else {
      errors.push({ path, error: "UPSTREAM_ERROR", message: "No content returned." });
      continue;
    }

    if (looksBinary(path, buf)) {
      files.push({ path, sha: file.sha, bytes: buf.byteLength, skipped: "binary", content: null });
      continue;
    }

    let text = buf.toString("utf8");
    const allLines = text.split("\n");
    let startLine = 1;

    const range = args.line_range?.[path];
    if (range) {
      const [from, to] = range;
      const s = Math.max(1, Math.floor(from));
      const e = Math.max(s, Math.floor(to));
      text = allLines.slice(s - 1, e).join("\n");
      startLine = s;
    }

    const { text: shaped, truncated, omittedLines } = middleTruncate(
      text, maxBytes, LIMITS.FILE_MAX_LINES,
    );
    const content = numbered ? numberLines(shaped, startLine) : shaped;
    totalBytes += Buffer.byteLength(content, "utf8");

    files.push({
      path,
      sha: file.sha,
      lines: allLines.length,
      bytes: buf.byteLength,
      truncated: truncated || undefined,
      omitted_lines: omittedLines || undefined,
      content,
    });
  }

  if (files.length === 0 && blocked.length === 0 && errors.length > 0) {
    throw new ToolError("NOT_FOUND", "None of the requested paths could be read.",
      "Call scan_repo_structure to list real paths at this ref.");
  }

  const hasTestFixtures = files.some((f) => f.content !== null && isTestFixturePath(f.path));
  const warnings = hasTestFixtures
    ? ["Heuristic token-shape redaction was relaxed for test/fixture paths; configured server secrets remain redacted."]
    : undefined;

  return { ref: ref ?? "(default branch)", files, errors, blocked, warnings, total_bytes: totalBytes };
}
