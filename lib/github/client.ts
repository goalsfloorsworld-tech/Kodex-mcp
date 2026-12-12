import { Octokit } from "@octokit/core";
import { restEndpointMethods } from "@octokit/plugin-rest-endpoint-methods";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { env, repoParts } from "@/lib/config/env";
import { ToolError } from "@/lib/mcp/errors";

const KodexOctokit = Octokit.plugin(restEndpointMethods, retry, throttling);
export type GH = InstanceType<typeof KodexOctokit>;

let cached: { token: string; client: GH } | null = null;

export function ghClient(): GH {
  const token = env.GITHUB_TOKEN;
  if (!token) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "GITHUB_TOKEN is not set, so GitHub tools are unavailable.",
      "Add GITHUB_TOKEN (a fine-grained PAT with Contents: read & write, Metadata: read, Pull requests: read & write) in this server's Vercel environment variables, then redeploy.",
    );
  }
  if (cached && cached.token === token) return cached.client;

  const client = new KodexOctokit({
    auth: token,
    userAgent: "kodex-mcp/1.0.0",
    request: { timeout: 20_000 },
    retry: { doNotRetry: [400, 401, 403, 404, 422] },
    throttle: {
      onRateLimit: (retryAfter: number, _opts: unknown, _o: unknown, retryCount: number) =>
        retryCount < 1,
      onSecondaryRateLimit: (retryAfter: number, _opts: unknown, _o: unknown, retryCount: number) =>
        retryCount < 1,
    },
  });

  cached = { token, client };
  return client;
}

export function requireRepo(): { owner: string; repo: string } {
  const parts = repoParts();
  if (!parts) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "GITHUB_REPO is not set (or is not in owner/repo form).",
      "Set GITHUB_REPO to the repository Kodex should operate on, e.g. acme/storefront.",
    );
  }
  return parts;
}

let defaultBranchCache: { repo: string; branch: string } | null = null;

/** Cached per instance: the repo's real default branch, for the deny-list. */
export async function repoDefaultBranch(gh: GH): Promise<string | undefined> {
  const { owner, repo } = requireRepo();
  const key = `${owner}/${repo}`;
  if (defaultBranchCache?.repo === key) return defaultBranchCache.branch;
  try {
    const { data } = await gh.rest.repos.get({ owner, repo });
    defaultBranchCache = { repo: key, branch: data.default_branch };
    return data.default_branch;
  } catch {
    return undefined;
  }
}

export function __resetGithubCacheForTests(): void {
  cached = null;
  defaultBranchCache = null;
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
