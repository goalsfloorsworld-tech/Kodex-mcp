import { IGNORED_DIRS, IGNORED_FILES, LIMITS, NEVER_IGNORED_DIRS } from "@/lib/config/constants";
import { type GH, requireRepo } from "@/lib/github/client";
import { toToolError } from "@/lib/mcp/errors";

export type TreeEntry = { path: string; type: "blob" | "tree"; size?: number };

export type ScanResult = {
  ref: string;
  head_sha: string;
  default_branch: string;
  tree: string[];
  framework_hints: string[];
  notable_files: Record<string, unknown>;
  counts: { files: number; shown: number; rolled_up: number; ignored: number };
  warnings: string[];
};

/** Tiny glob: `**` crosses separators, `*` does not, `?` is one char. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

export function isIgnoredTreePath(path: string): boolean {
  const segs = path.split("/");
  if (segs[0] && NEVER_IGNORED_DIRS.has(segs[0])) return false;
  if (segs.some((s, i) => i < segs.length - 1 && IGNORED_DIRS.has(s))) return true;
  const base = segs[segs.length - 1];
  return !!base && IGNORED_FILES.has(base);
}

const CONFIG_FIRST = [
  "package.json", "pnpm-workspace.yaml", "turbo.json", "next.config.ts", "next.config.js",
  "next.config.mjs", "tsconfig.json", "vercel.json", "vite.config.ts", "svelte.config.js",
  "nuxt.config.ts", "astro.config.mjs", "drizzle.config.ts", "prisma/schema.prisma",
];

export function detectFrameworks(paths: readonly string[]): string[] {
  const set = new Set(paths);
  const has = (p: string) => set.has(p) || paths.some((x) => x === p);
  const any = (re: RegExp) => paths.some((p) => re.test(p));
  const hints: string[] = [];
  if (any(/^next\.config\.(ts|js|mjs|cjs)$/)) hints.push("nextjs");
  if (any(/^(vite\.config\.(ts|js)|index\.html)$/)) hints.push("vite");
  if (any(/^svelte\.config\.(js|ts)$/)) hints.push("sveltekit");
  if (any(/^nuxt\.config\.(ts|js)$/)) hints.push("nuxt");
  if (any(/^astro\.config\.(mjs|ts|js)$/)) hints.push("astro");
  if (any(/^remix\.config\.(js|ts)$/)) hints.push("remix");
  if (any(/^supabase\//)) hints.push("supabase");
  if (any(/^prisma\/schema\.prisma$/)) hints.push("prisma");
  if (any(/^drizzle(\.config\.(ts|js))?/)) hints.push("drizzle");
  if (any(/^tailwind\.config\.|^postcss\.config\./) || has("app/globals.css")) hints.push("tailwind");
  if (any(/^(Dockerfile|docker-compose\.ya?ml)$/)) hints.push("docker");
  return [...new Set(hints)];
}

export function detectPackageManager(paths: readonly string[]): string | undefined {
  if (paths.includes("pnpm-lock.yaml")) return "pnpm";
  if (paths.includes("yarn.lock")) return "yarn";
  if (paths.includes("bun.lockb") || paths.includes("bun.lock")) return "bun";
  if (paths.includes("package-lock.json")) return "npm";
  return undefined;
}

/**
 * Collapse the biggest directories into one-line rollups until the listing fits.
 * Directories closest to the budget-busting end go first.
 */
export function rollupToBudget(paths: string[], max: number): { lines: string[]; rolledUp: number } {
  if (paths.length <= max) return { lines: paths, rolledUp: 0 };

  const byDir = new Map<string, string[]>();
  for (const p of paths) {
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "";
    const list = byDir.get(dir);
    if (list) list.push(p);
    else byDir.set(dir, [p]);
  }

  const candidates = [...byDir.entries()]
    .filter(([dir]) => dir !== "")
    .sort((a, b) => b[1].length - a[1].length);

  const rolled = new Set<string>();
  let remaining = paths.length;
  const summaries: string[] = [];

  for (const [dir, members] of candidates) {
    if (remaining <= max) break;
    if (members.length < 3) continue;
    for (const m of members) rolled.add(m);
    summaries.push(`${dir}  [rollup: ${members.length} files]`);
    remaining = remaining - members.length + 1;
  }

  const kept = paths.filter((p) => !rolled.has(p));
  const lines = [...kept, ...summaries].sort(sortPaths);
  return { lines: lines.slice(0, max), rolledUp: rolled.size };
}

function rank(p: string): number {
  const base = p.split("/").pop() ?? p;
  if (CONFIG_FIRST.includes(p) || CONFIG_FIRST.includes(base)) return 0;
  if (p.startsWith("ai/")) return 1;
  if (/\.(sql|prisma)$/.test(p)) return 2;
  return 3;
}

export function sortPaths(a: string, b: string): number {
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  return a.localeCompare(b);
}

export async function scanRepoStructure(
  gh: GH,
  args: {
    repo?: string;
    path?: string;
    ref?: string;
    max_depth?: number;
    include_sizes?: boolean;
    filter?: string;
  },
): Promise<ScanResult> {
  const { owner, repo } = requireRepo(args.repo);
  const warnings: string[] = [];

  let defaultBranch = "main";
  try {
    const { data } = await gh.rest.repos.get({ owner, repo });
    defaultBranch = data.default_branch;
  } catch (e) {
    throw toToolError(e, "scan_repo_structure (repos.get)");
  }

  const ref = args.ref?.trim() || defaultBranch;

  let headSha: string;
  try {
    const { data } = await gh.rest.repos.getCommit({ owner, repo, ref });
    headSha = data.sha;
  } catch (e) {
    throw toToolError(e, `scan_repo_structure (resolving ref "${ref}")`);
  }

  let raw: TreeEntry[];
  let truncated = false;
  try {
    const { data } = await gh.rest.git.getTree({
      owner, repo, tree_sha: headSha, recursive: "1",
    });
    truncated = Boolean(data.truncated);
    raw = (data.tree ?? [])
      .filter((t) => typeof t.path === "string" && (t.type === "blob" || t.type === "tree"))
      .map((t) => ({
        path: t.path as string,
        type: t.type === "tree" ? ("tree" as const) : ("blob" as const),
        size: t.size,
      }));
  } catch (e) {
    throw toToolError(e, "scan_repo_structure (git.getTree)");
  }

  if (truncated) {
    warnings.push(
      "GitHub truncated the tree (very large repository). The listing below is partial; use the `path` argument to scan a subdirectory.",
    );
  }

  const allBlobs = raw.filter((t) => t.type === "blob").map((t) => t.path);
  const totalFiles = allBlobs.length;

  const subPath = (args.path ?? "").replace(/^\/+|\/+$/g, "");
  const maxDepth = Math.min(args.max_depth ?? 6, LIMITS.TREE_MAX_DEPTH);
  const filterRe = args.filter ? globToRegExp(args.filter) : null;

  let ignored = 0;
  const kept: TreeEntry[] = [];
  for (const t of raw) {
    if (t.type !== "blob") continue;
    if (subPath && !(t.path === subPath || t.path.startsWith(`${subPath}/`))) continue;
    if (isIgnoredTreePath(t.path)) { ignored++; continue; }
    const rel = subPath ? t.path.slice(subPath.length + 1) : t.path;
    if (rel.split("/").length > maxDepth) { ignored++; continue; }
    if (filterRe && !filterRe.test(t.path)) continue;
    kept.push(t);
  }

  const keptPaths = kept.map((t) => t.path).sort(sortPaths);
  const { lines, rolledUp } = rollupToBudget(keptPaths, LIMITS.TREE_MAX_ENTRIES);

  const display = args.include_sizes
    ? lines.map((l) => {
        const entry = kept.find((k) => k.path === l);
        return entry?.size !== undefined ? `${l}  (${entry.size}B)` : l;
      })
    : lines;

  const schema = allBlobs.filter((p) =>
    /^supabase\/migrations\/.*\.sql$/.test(p) ||
    /^supabase\/schema\.sql$/.test(p) ||
    /^prisma\/(schema\.prisma|migrations\/.*\/migration\.sql)$/.test(p) ||
    /^drizzle\/.*\.sql$/.test(p) ||
    /^(db|sql|migrations)\/.*\.sql$/.test(p));

  const handoffs = allBlobs.filter((p) => /^ai\/[^/]+\/handoff\.md$/.test(p));
  const aiMigrations = allBlobs.filter((p) => /^ai\/[^/]+\/db\/.*\.sql$/.test(p));

  const notable: Record<string, unknown> = {
    package_manager: detectPackageManager(allBlobs),
    schema: schema.slice(0, 20),
    config: allBlobs.filter((p) => CONFIG_FIRST.includes(p)).slice(0, 12),
  };
  if (handoffs.length || aiMigrations.length) {
    notable.ai_workspace = {
      handoffs,
      migrations: aiMigrations.slice(0, 20),
    };
  }

  return {
    ref,
    head_sha: headSha,
    default_branch: defaultBranch,
    tree: display,
    framework_hints: detectFrameworks(allBlobs),
    notable_files: notable,
    counts: {
      files: totalFiles,
      shown: display.length,
      rolled_up: rolledUp,
      ignored,
    },
    warnings,
  };
}
