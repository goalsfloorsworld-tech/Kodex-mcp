import { LIMITS } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { resolveTargetRepo } from "@/lib/github/client";
import { resolveVercelProjectId, sleep, vercelFetch } from "@/lib/vercel/client";

export type ReadyState =
  | "QUEUED" | "INITIALIZING" | "BUILDING" | "READY" | "ERROR" | "CANCELED" | "BLOCKED";

const TERMINAL = new Set<ReadyState>(["READY", "ERROR", "CANCELED", "BLOCKED"]);

export type VercelDeployment = {
  uid?: string;
  id?: string;
  projectId?: string;
  name?: string;
  url?: string | null;
  created?: number;
  state?: ReadyState;
  readyState?: ReadyState;
  readySubstate?: string;
  target?: string | null;
  inspectorUrl?: string | null;
  errorCode?: string;
  errorMessage?: string | null;
  errorStep?: string;
  oomReport?: string;
  meta?: Record<string, string>;
  duration?: { startTime?: number; endTime?: number; timeToReady?: number };
};

export type PreviewPayload = Record<string, unknown>;

function depId(d: VercelDeployment): string | undefined {
  return d.uid ?? d.id;
}

function stateOf(d: VercelDeployment): ReadyState {
  return (d.readyState ?? d.state ?? "QUEUED") as ReadyState;
}

export function slugifyBranch(branch: string): string {
  return branch.toLowerCase().replace(/[/_]/g, "-").replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 63);
}

export async function resolveProjectForCall(
  opts: { repo?: string; projectId?: string },
  deadline: number,
): Promise<string> {
  if (opts.projectId?.trim()) return opts.projectId.trim();
  if (opts.repo?.trim()) return resolveVercelProjectId(opts.repo.trim(), undefined, deadline);
  if (env.GITHUB_REPO) return resolveVercelProjectId(env.GITHUB_REPO, undefined, deadline);
  if (env.KODEX_VERCEL_PROJECT_ID) return env.KODEX_VERCEL_PROJECT_ID;
  if (env.GITHUB_TOKEN) {
    const target = await resolveTargetRepo(undefined);
    return resolveVercelProjectId(target.fullName, undefined, deadline);
  }
  return resolveVercelProjectId("", undefined, deadline);
}

/** Find the deployment for a commit SHA (preferred) or the newest on a branch. */
export async function findDeployment(
  opts: { repo?: string; projectId?: string; commit_sha?: string; branch?: string; deadline: number },
): Promise<{ chosen: VercelDeployment | null; supersededReady: VercelDeployment | null }> {
  const projectId = await resolveProjectForCall(opts, opts.deadline);
  const query: Record<string, string | number> = { projectId, limit: 10 };
  if (opts.commit_sha) query.sha = opts.commit_sha;
  else if (opts.branch) query.branch = opts.branch;

  const res = await vercelFetch<{ deployments?: VercelDeployment[] }>("/v7/deployments", {
    query, deadline: opts.deadline,
  });
  const all = res.deployments ?? [];
  if (all.length === 0) return { chosen: null, supersededReady: null };

  const sorted = [...all].sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  // Prefer previews (target === null) over production builds of the same SHA.
  const previews = sorted.filter((d) => d.target == null);
  const pool = previews.length ? previews : sorted;

  const newest = pool[0] ?? null;
  const supersededReady =
    newest && stateOf(newest) === "CANCELED"
      ? (pool.find((d) => stateOf(d) === "READY") ?? null)
      : null;

  return { chosen: newest, supersededReady };
}

export async function getDeployment(id: string, deadline: number): Promise<VercelDeployment> {
  return vercelFetch<VercelDeployment>(`/v13/deployments/${encodeURIComponent(id)}`, {
    query: { withGitRepoInfo: "true" },
    deadline,
  });
}

/** How many consecutive builds failed on this branch — the real self-heal budget signal. */
export async function failedDeploymentsOnBranch(
  branch: string,
  deadline: number,
  opts: { repo?: string; projectId?: string } = {},
): Promise<number> {
  try {
    const projectId = await resolveProjectForCall(opts, deadline);
    const res = await vercelFetch<{ deployments?: VercelDeployment[] }>("/v7/deployments", {
      query: { projectId, branch, state: "ERROR", limit: 10 },
      deadline,
    });
    return res.deployments?.length ?? 0;
  } catch {
    return 0;
  }
}

function withBypass(url: string): string {
  const bypass = env.KODEX_VERCEL_PROTECTION_BYPASS;
  if (!bypass) return url;
  const u = new URL(url);
  u.searchParams.set("x-vercel-protection-bypass", bypass);
  u.searchParams.set("x-vercel-set-bypass-cookie", "true");
  return u.toString();
}

function terminalPayload(d: VercelDeployment, branch?: string): PreviewPayload {
  const state = stateOf(d);
  const id = depId(d);
  const base: PreviewPayload = {
    state,
    deployment_id: id,
    commit_sha: d.meta?.githubCommitSha ?? d.meta?.gitCommitSha,
    branch: branch ?? d.meta?.githubCommitRef ?? d.meta?.gitCommitRef,
    inspector_url: d.inspectorUrl ?? undefined,
  };

  if (state === "READY") {
    const host = d.url ?? "";
    const direct = host ? withBypass(`https://${host}`) : undefined;
    const slug = base.branch ? slugifyBranch(String(base.branch)) : undefined;
    const aliasHint = slug && d.name ? `https://${d.name}-git-${slug}.vercel.app` : undefined;
    return {
      ...base,
      preview_url: direct,
      branch_alias_hint: aliasHint,
      build_duration_seconds: d.duration?.timeToReady
        ? Math.round(d.duration.timeToReady / 1000)
        : undefined,
      next_step:
        "Give the user this preview_url and ask them to confirm it looks right before you open a PR.",
    };
  }

  if (state === "ERROR") {
    return {
      ...base,
      error_code: d.errorCode ?? "BUILD_FAILED",
      error_message: d.errorMessage ?? undefined,
      error_step: d.errorStep,
      oom: d.oomReport ? true : undefined,
      next_step: `Call get_build_logs with deployment_id='${id}' to see the compiler output, then fix and re-commit.`,
    };
  }

  if (state === "CANCELED") {
    return {
      ...base,
      next_step:
        "A newer commit superseded this build. Poll get_preview_deployment with the newest commit_sha instead.",
    };
  }

  // BLOCKED
  return {
    ...base,
    next_step:
      "This deployment is BLOCKED, which is an account-level limit (concurrency or spending), not a code problem. Tell the user to check their Vercel plan limits.",
  };
}

export async function watchPreviewDeployment(args: {
  repo?: string;
  commit_sha?: string;
  branch?: string;
  wait_seconds?: number;
}): Promise<PreviewPayload> {
  const started = Date.now();
  const budgetMs = Math.min(
    (args.wait_seconds ?? 45) * 1000,
    LIMITS.POLL_MAX_WAIT_S * 1000,
    LIMITS.HARD_DEADLINE_MS,
  );
  const deadline = started + budgetMs;
  const backoff = [3_000, 3_000, 5_000, 5_000, 8_000, 8_000, 10_000];

  let i = 0;
  let found: VercelDeployment | null = null;

  for (;;) {
    const callDeadline = Math.min(Date.now() + 15_000, Math.max(deadline, Date.now() + 5_000));

    if (!found) {
      const { chosen, supersededReady } = await findDeployment({
        repo: args.repo, commit_sha: args.commit_sha, branch: args.branch, deadline: callDeadline,
      });
      if (chosen && stateOf(chosen) === "CANCELED" && supersededReady) {
        return {
          ...terminalPayload(supersededReady, args.branch),
          note: "The newest build for this SHA was cancelled; returning an earlier READY build of the same commit.",
        };
      }
      found = chosen;
    } else {
      const id = depId(found);
      if (id) found = await getDeployment(id, callDeadline);
    }

    if (found) {
      const state = stateOf(found);
      if (TERMINAL.has(state)) return terminalPayload(found, args.branch);
    }

    const elapsed = Math.round((Date.now() - started) / 1000);
    if (Date.now() >= deadline) {
      if (!found) {
        return {
          state: "PENDING_CREATION",
          elapsed_seconds: elapsed,
          message:
            "No deployment exists for this commit yet. Vercel usually registers one within 10-20s of the push.",
          poll_again_in: 15,
          checklist:
            elapsed >= 45
              ? [
                  "Is the Vercel project connected to this GitHub repository?",
                  "Is 'Automatic deployments from Git' enabled in Project Settings -> Git?",
                  "Does the app's vercel.json have an ignoreCommand that skipped this commit?",
                  "Is this branch excluded by an ignored-branch pattern?",
                ]
              : undefined,
          next_step: "Call get_preview_deployment again with the same commit_sha.",
        };
      }
      return {
        state: "BUILDING",
        deployment_id: depId(found),
        commit_sha: args.commit_sha,
        branch: args.branch ?? found.meta?.githubCommitRef,
        inspector_url: found.inspectorUrl ?? undefined,
        elapsed_seconds: elapsed,
        poll_again_in: 15,
        next_step: "Call get_preview_deployment again with the same commit_sha.",
      };
    }

    await sleep(backoff[Math.min(i++, backoff.length - 1)] ?? 10_000);
  }
}
