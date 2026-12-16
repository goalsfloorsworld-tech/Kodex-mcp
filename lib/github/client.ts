import { Octokit } from "@octokit/core";
import { restEndpointMethods } from "@octokit/plugin-rest-endpoint-methods";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { env, repoParts } from "@/lib/config/env";
import { ToolError, toToolError } from "@/lib/mcp/errors";

const KodexOctokit = Octokit.plugin(restEndpointMethods, retry, throttling);
export type GH = InstanceType<typeof KodexOctokit>;

export type RepoRef = { owner: string; repo: string; fullName: string };

export type PushableRepo = {
  full_name: string;
  default_branch: string;
  private: boolean;
  updated_at?: string;
};

let cached: { token: string; client: GH } | null = null;
const defaultBranchCache = new Map<string, string>();

export function ghClient(): GH {
  const token = env.GITHUB_TOKEN;
  if (!token) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "GITHUB_TOKEN is not set, so GitHub tools are unavailable.",
      "Add GITHUB_TOKEN (a PAT with repository read/write + pull request permissions) in this server's Vercel environment variables, then redeploy.",
    );
  }
  if (cached && cached.token === token) return cached.client;

  const client = new KodexOctokit({
    auth: token,
    userAgent: "kodex-mcp/1.1.0",
    request: { timeout: 20_000 },
    retry: { doNotRetry: [400, 401, 403, 404, 422] },
    throttle: {
      onRateLimit: (_retryAfter: number, _opts: unknown, _o: unknown, retryCount: number) =>
        retryCount < 1,
      onSecondaryRateLimit: (_retryAfter: number, _opts: unknown, _o: unknown, retryCount: number) =>
        retryCount < 1,
    },
  });

  cached = { token, client };
  return client;
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export function parseRepoRef(fullName: string): RepoRef | null {
  const trimmed = fullName.trim();
  if (!REPO_RE.test(trimmed)) return null;
  const parts = repoParts(trimmed);
  if (!parts) return null;
  return { owner: parts.owner, repo: parts.repo, fullName: `${parts.owner}/${parts.repo}` };
}

/**
 * Synchronous repo lookup when an explicit repo string or GITHUB_REPO fallback is expected.
 * Prefer `resolveTargetRepo()` in tool handlers so single-repo tokens auto-select.
 */
export function requireRepo(repoOverride?: string): RepoRef {
  if (repoOverride !== undefined) {
    const parsed = parseRepoRef(repoOverride);
    if (!parsed) {
      throw new ToolError(
        "VALIDATION",
        `Invalid repo "${repoOverride}".`,
        "Pass repo in 'owner/name' form, e.g. 'acme/storefront'. Call list_repos to see accessible repositories.",
      );
    }
    return parsed;
  }
  const fallback = env.GITHUB_REPO ? parseRepoRef(env.GITHUB_REPO) : null;
  if (!fallback) {
    throw new ToolError(
      "VALIDATION",
      "Target repository is required.",
      "Call list_repos and pass repo: 'owner/name' to this tool (or set GITHUB_REPO as a default fallback).",
    );
  }
  return fallback;
}

export async function listPushableRepos(gh: GH): Promise<PushableRepo[]> {
  try {
    const { data } = await gh.rest.repos.listForAuthenticatedUser({
      affiliation: "owner,collaborator,organization_member",
      sort: "updated",
      per_page: 50,
    });
    return data
      .filter((r) => r.permissions?.push === true)
      .map((r) => ({
        full_name: r.full_name,
        default_branch: r.default_branch ?? "main",
        private: Boolean(r.private),
        updated_at: r.updated_at ?? undefined,
      }));
  } catch (e) {
    throw toToolError(e, "listing accessible repositories");
  }
}

/**
 * Resolve which GitHub repository a tool operates on:
 *   1. Explicit `argsRepo` (validated against `owner/name`)
 *   2. Optional `GITHUB_REPO` env fallback
 *   3. If the token has push access to exactly 1 repo, auto-select it
 *   4. Otherwise fail with an actionable VALIDATION hint to call `list_repos`.
 */
export async function resolveTargetRepo(argsRepo?: string, ghOverride?: GH): Promise<RepoRef> {
  const explicit = argsRepo?.trim();
  if (explicit) {
    const parsed = parseRepoRef(explicit);
    if (!parsed) {
      throw new ToolError(
        "VALIDATION",
        `Invalid repo "${argsRepo}".`,
        "Pass repo in 'owner/name' form, e.g. 'acme/storefront'. Call list_repos to list accessible repositories.",
      );
    }
    return parsed;
  }

  if (env.GITHUB_REPO) {
    const fallback = parseRepoRef(env.GITHUB_REPO);
    if (!fallback) {
      throw new ToolError(
        "VALIDATION",
        `Invalid GITHUB_REPO "${env.GITHUB_REPO}".`,
        "Set GITHUB_REPO to 'owner/name', or pass repo: 'owner/name' explicitly.",
      );
    }
    return fallback;
  }

  const gh = ghOverride ?? ghClient();
  const pushable = await listPushableRepos(gh);

  if (pushable.length === 1) {
    const only = parseRepoRef(pushable[0]!.full_name);
    if (only) return only;
  }

  if (pushable.length === 0) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "No pushable GitHub repositories are accessible with this GITHUB_TOKEN.",
      "Grant push access to at least one repo, or call create_repo to create a new repository.",
    );
  }

  throw new ToolError(
    "VALIDATION",
    `Multiple repositories are accessible (${pushable.length}); no default GITHUB_REPO is set.`,
    "Call list_repos first, then pass repo: 'owner/name' to this tool.",
  );
}

/** Cached per instance & repo: the repo's real default branch, for the deny-list. */
export async function repoDefaultBranch(gh: GH, target: RepoRef): Promise<string | undefined> {
  const key = target.fullName.toLowerCase();
  const hit = defaultBranchCache.get(key);
  if (hit) return hit;
  try {
    const { data } = await gh.rest.repos.get({ owner: target.owner, repo: target.repo });
    defaultBranchCache.set(key, data.default_branch);
    return data.default_branch;
  } catch {
    return undefined;
  }
}

export function __resetGithubCacheForTests(): void {
  cached = null;
  defaultBranchCache.clear();
}

/** Bounded-concurrency map. Keeps us inside GitHub's abuse limits. */
export async function pMap<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency = 6,
): Promise<Array<PromiseSettledResult<R>>> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      const item = items[i] as T;
      try {
        results[i] = { status: "fulfilled", value: await fn(item, i) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}
