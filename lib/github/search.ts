import { LIMITS } from "@/lib/config/constants";
import { type GH, pMap, requireRepo } from "@/lib/github/client";
import { isIgnoredTreePath } from "@/lib/github/tree";
import { isAllowedEnvExample } from "@/lib/guards/paths";
import { SECRET_PATH_PATTERNS } from "@/lib/config/constants";

export type SearchMatch = {
  line: number;
  text: string;
  before?: string[];
  after?: string[];
};
export type SearchResult = { path: string; matches: SearchMatch[] };

const NOTE =
  "GitHub code search indexes the default branch only. For preview-branch state, use read_files_batch.";

function isSearchable(path: string): boolean {
  if (isIgnoredTreePath(path)) return false;
  if (isAllowedEnvExample(path)) return true;
  return !SECRET_PATH_PATTERNS.some((re) => re.test(path));
}

export async function searchCode(
  gh: GH,
  args: {
    repo?: string;
    query: string;
    path_filter?: string;
    extension?: string;
    max_results?: number;
    context_lines?: number;
    ref?: string;
  },
): Promise<{ method: string; query: string; total: number; shown: number; results: SearchResult[]; note: string; warnings?: string[] }> {
  const { owner, repo } = requireRepo(args.repo);
  const max = Math.min(args.max_results ?? 15, LIMITS.SEARCH_MAX_RESULTS);
  const ctxLines = Math.min(args.context_lines ?? 2, 5);

  const qualifiers = [`repo:${owner}/${repo}`];
  if (args.path_filter) qualifiers.push(`path:${args.path_filter}`);
  if (args.extension) qualifiers.push(`extension:${args.extension.replace(/^\./, "")}`);
  const q = `${args.query} ${qualifiers.join(" ")}`;

  try {
    const res = await gh.rest.search.code({
      q,
      per_page: max,
      headers: { accept: "application/vnd.github.text-match+json" },
    });

    const results: SearchResult[] = [];
    for (const item of res.data.items ?? []) {
      if (!isSearchable(item.path)) continue;
      const tm = (item as { text_matches?: Array<{ fragment?: string }> }).text_matches ?? [];
      const matches: SearchMatch[] = tm
        .map((m) => m.fragment?.trim())
        .filter((f): f is string => !!f)
        .slice(0, 3)
        .map((fragment) => ({ line: 0, text: fragment.split("\n").slice(0, 4).join("\n") }));
      results.push({ path: item.path, matches: matches.length ? matches : [{ line: 0, text: "(match in file)" }] });
    }

    if (results.length > 0) {
      return {
        method: "github_search",
        query: args.query,
        total: res.data.total_count ?? results.length,
        shown: results.length,
        results,
        note: NOTE,
      };
    }
  } catch {
    // 403 (10 req/min limit), 422 (unindexed/private), or an empty index.
    // Fall through to the local scan rather than failing the call.
  }

  return fallbackScan(gh, args, max, ctxLines);
}

/**
 * Fetch candidate files and grep them locally. Slower and incomplete, but it
 * works on non-default branches and on repos GitHub has not indexed.
 */
async function fallbackScan(
  gh: GH,
  args: { repo?: string; query: string; path_filter?: string; extension?: string; ref?: string },
  max: number,
  ctxLines: number,
) {
  const { owner, repo } = requireRepo(args.repo);
  const ref = args.ref;

  let headSha: string;
  try {
    const { data } = await gh.rest.repos.getCommit({ owner, repo, ref: ref ?? "HEAD" });
    headSha = data.sha;
  } catch {
    return {
      method: "fallback_scan",
      query: args.query,
      total: 0,
      shown: 0,
      results: [],
      note: NOTE,
      warnings: ["Could not resolve the ref for a local scan."],
    };
  }

  const { data: tree } = await gh.rest.git.getTree({
    owner, repo, tree_sha: headSha, recursive: "1",
  });

  const ext = args.extension?.replace(/^\./, "").toLowerCase();
  const candidates = (tree.tree ?? [])
    .filter((t) => t.type === "blob" && typeof t.path === "string")
    .map((t) => t.path as string)
    .filter(isSearchable)
    .filter((p) => (args.path_filter ? p.startsWith(args.path_filter.replace(/^\/+/, "")) : true))
    .filter((p) => (ext ? p.toLowerCase().endsWith(`.${ext}`) : /\.(ts|tsx|js|jsx|mjs|cjs|sql|md|json|ya?ml|css|py|go|rs|rb|java|php|svelte|vue|astro)$/i.test(p)))
    .slice(0, 60);

  const needle = args.query.toLowerCase();
  const settled = await pMap(candidates, async (path) => {
    const res = await gh.rest.repos.getContent({ owner, repo, path, ...(ref ? { ref } : {}) });
    const d = res.data as { content?: string; encoding?: string };
    if (!d.content || d.encoding !== "base64") return null;
    const text = Buffer.from(d.content, "base64").toString("utf8");
    if (text.includes("\0")) return null;
    const lines = text.split("\n");
    const matches: SearchMatch[] = [];
    for (let i = 0; i < lines.length && matches.length < 3; i++) {
      const line = lines[i]!;
      if (line.toLowerCase().includes(needle)) {
        matches.push({
          line: i + 1,
          text: line.slice(0, 300),
          before: ctxLines ? lines.slice(Math.max(0, i - ctxLines), i).map((l) => l.slice(0, 200)) : undefined,
          after: ctxLines ? lines.slice(i + 1, i + 1 + ctxLines).map((l) => l.slice(0, 200)) : undefined,
        });
      }
    }
    return matches.length ? ({ path, matches } satisfies SearchResult) : null;
  }, 8);

  const results = settled
    .filter((r): r is PromiseFulfilledResult<SearchResult | null> => r.status === "fulfilled")
    .map((r) => r.value)
    .filter((v): v is SearchResult => v !== null)
    .slice(0, max);

  return {
    method: "fallback_scan",
    query: args.query,
    total: results.length,
    shown: results.length,
    results,
    note: NOTE,
    warnings: [
      `Local scan over ${candidates.length} candidate files; results may be incomplete. Narrow with path_filter or extension for better coverage.`,
    ],
  };
}
