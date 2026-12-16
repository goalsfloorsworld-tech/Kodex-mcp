import { createHmac } from "node:crypto";
import { constantTimeEqual } from "@/lib/checks/unlock";
import { env } from "@/lib/config/env";
import { MIN_MCP_AUTH_SECRET_LEN, resolveRuntimeConfig } from "@/lib/config/runtime";
import { getCiChecks } from "@/lib/github/checks";
import { type GH, parseRepoRef, repoDefaultBranch, requireRepo } from "@/lib/github/client";
import { findOpenPr } from "@/lib/github/pr";
import { assertBranchAllowed, assertValidBranchName } from "@/lib/guards/branches";
import { ToolError, httpStatus, toToolError } from "@/lib/mcp/errors";
import { resolveVercelProjectId } from "@/lib/vercel/client";
import { watchPreviewDeployment } from "@/lib/vercel/deployments";

const TOKEN_PREFIX = "kodex_merge_v1";
const HMAC_CONTEXT = "kodex-merge-challenge-v1";
export const MERGE_CHALLENGE_TTL_SECONDS = 600;

export type MergeMethod = "squash" | "merge" | "rebase";

export type MergeChallengePayload = {
  v: 1;
  repo: string;
  pr_number: number;
  head_sha: string;
  merge_method: MergeMethod;
  delete_branch_after_merge: boolean;
  exp: number;
};

function requireChallengeSecret(explicitSecret?: string): string {
  const secret = explicitSecret ?? env.MCP_AUTH_SECRET;
  if (!secret || secret.length < MIN_MCP_AUTH_SECRET_LEN) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "MCP_AUTH_SECRET is not configured (minimum 32 characters).",
      "Set MCP_AUTH_SECRET in Vercel Environment Variables to sign merge approval challenges.",
    );
  }
  return secret;
}

function challengeHmacKey(secret: string): Buffer {
  // Domain-separated from direct Bearer / OAuth / DASHBOARD_PASSWORD keys.
  return createHmac("sha256", secret).update(HMAC_CONTEXT).digest();
}

function signSegment(b64Payload: string, secret: string): string {
  return createHmac("sha256", challengeHmacKey(secret))
    .update(`${TOKEN_PREFIX}.${b64Payload}`)
    .digest("base64url");
}

export function signMergeChallenge(
  input: Omit<MergeChallengePayload, "v" | "exp"> & { exp?: number },
  explicitSecret?: string,
): string {
  const secret = requireChallengeSecret(explicitSecret);
  const parsedRepo = parseRepoRef(input.repo);
  if (!parsedRepo) {
    throw new ToolError("VALIDATION", `Invalid repo "${input.repo}" in merge challenge.`);
  }
  if (!Number.isInteger(input.pr_number) || input.pr_number <= 0) {
    throw new ToolError("VALIDATION", "Invalid pr_number in merge challenge.");
  }
  if (!/^[0-9a-f]{40}$/i.test(input.head_sha)) {
    throw new ToolError("VALIDATION", "Invalid 40-char commit head_sha in merge challenge.");
  }

  const payload: MergeChallengePayload = {
    v: 1,
    repo: parsedRepo.fullName,
    pr_number: input.pr_number,
    head_sha: input.head_sha,
    merge_method: input.merge_method,
    delete_branch_after_merge: Boolean(input.delete_branch_after_merge),
    exp: input.exp ?? Math.floor(Date.now() / 1000) + MERGE_CHALLENGE_TTL_SECONDS,
  };
  const b64Payload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signSegment(b64Payload, secret);
  return `${TOKEN_PREFIX}.${b64Payload}.${sig}`;
}

export function verifyMergeChallenge(token: string, explicitSecret?: string): MergeChallengePayload {
  const secret = requireChallengeSecret(explicitSecret);
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    throw new ToolError("VALIDATION", "Invalid merge approval challenge format.");
  }
  const [, b64Payload, suppliedSig] = parts as [string, string, string];
  const expectedSig = signSegment(b64Payload, secret);
  if (!constantTimeEqual(suppliedSig, expectedSig)) {
    throw new ToolError("VALIDATION", "Merge approval challenge signature is invalid or was tampered with.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(b64Payload, "base64url").toString("utf8"));
  } catch {
    throw new ToolError("VALIDATION", "Malformed merge approval challenge payload.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ToolError("VALIDATION", "Malformed merge approval challenge payload.");
  }
  const p = parsed as Partial<MergeChallengePayload>;
  if (p.v !== 1) {
    throw new ToolError("VALIDATION", "Unsupported merge approval challenge version.");
  }
  const repoRef = typeof p.repo === "string" ? parseRepoRef(p.repo) : null;
  if (!repoRef) {
    throw new ToolError("VALIDATION", "Invalid repository in merge approval challenge.");
  }
  if (typeof p.pr_number !== "number" || !Number.isInteger(p.pr_number) || p.pr_number <= 0) {
    throw new ToolError("VALIDATION", "Invalid PR number in merge approval challenge.");
  }
  if (typeof p.head_sha !== "string" || !/^[0-9a-f]{40}$/i.test(p.head_sha)) {
    throw new ToolError("VALIDATION", "Invalid head_sha in merge approval challenge.");
  }
  if (p.merge_method !== "squash" && p.merge_method !== "merge" && p.merge_method !== "rebase") {
    throw new ToolError("VALIDATION", "Invalid merge_method in merge approval challenge.");
  }
  if (typeof p.exp !== "number" || !Number.isFinite(p.exp)) {
    throw new ToolError("VALIDATION", "Missing expiration in merge approval challenge.");
  }
  if (p.exp <= Math.floor(Date.now() / 1000)) {
    throw new ToolError(
      "CONFLICT",
      "This merge approval link has expired (10-minute limit). Ask the AI to re-run merge_pr for a fresh link.",
    );
  }

  return {
    v: 1,
    repo: repoRef.fullName,
    pr_number: p.pr_number,
    head_sha: p.head_sha,
    merge_method: p.merge_method,
    delete_branch_after_merge: Boolean(p.delete_branch_after_merge),
    exp: p.exp,
  };
}

export function resolvePublicBaseUrl(requestOrigin?: string): string {
  const cleanedOrigin = requestOrigin?.trim().replace(/\/+$/, "");
  if (cleanedOrigin && /^https?:\/\//i.test(cleanedOrigin)) {
    return cleanedOrigin;
  }
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (prod) {
    const cleanHost = prod.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    if (cleanHost) return `https://${cleanHost}`;
  }
  const deploymentUrl = process.env.VERCEL_URL?.trim();
  if (deploymentUrl) {
    const cleanHost = deploymentUrl.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    if (cleanHost) return `https://${cleanHost}`;
  }
  return "";
}

export async function requestMergeApproval(
  gh: GH,
  args: {
    repo?: string;
    pr_number?: number;
    branch?: string;
    merge_method?: MergeMethod;
    delete_branch_after_merge?: boolean;
    requestOrigin?: string;
  },
): Promise<Record<string, unknown>> {
  if (!env.ALLOW_MERGE) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "Merging is disabled on this Kodex deployment (ALLOW_MERGE is not 'true').",
      "Give the user the PR URL so they can merge on GitHub, or set ALLOW_MERGE=true and redeploy to enable 1-click /merge approval.",
    );
  }

  const target = requireRepo(args.repo);
  const { owner, repo } = target;
  const mergeMethod: MergeMethod = args.merge_method ?? "squash";
  const deleteBranchAfterMerge = args.delete_branch_after_merge ?? true;

  if (!args.pr_number && !args.branch?.trim()) {
    throw new ToolError(
      "VALIDATION",
      "Pass pr_number or branch to prepare a merge approval challenge.",
      "Use the branch name or PR number from create_or_merge_pr.",
    );
  }

  let prNumber = args.pr_number;
  if (!prNumber && args.branch) {
    const openPr = await findOpenPr(gh, target, args.branch.trim());
    if (!openPr) {
      throw new ToolError(
        "NOT_FOUND",
        `No open pull request found for branch "${args.branch}" in ${target.fullName}.`,
        'Call create_or_merge_pr with action:"create" first, or pass pr_number.',
      );
    }
    prNumber = openPr.number;
  }

  const { data: pr } = await gh.rest.pulls.get({ owner, repo, pull_number: prNumber! });
  if (pr.merged) {
    throw new ToolError("CONFLICT", `Pull request #${pr.number} is already merged.`);
  }
  if (pr.state !== "open") {
    throw new ToolError("CONFLICT", `Pull request #${pr.number} is not open (state: ${pr.state}).`);
  }
  if (pr.draft) {
    throw new ToolError(
      "CONFLICT",
      `Pull request #${pr.number} is a draft.`,
      "Mark the pull request ready for review before requesting merge approval.",
    );
  }

  const defaultBranch = await repoDefaultBranch(gh, target);
  assertValidBranchName(pr.base.ref);
  assertBranchAllowed(pr.head.ref, defaultBranch);

  if (pr.mergeable === false || pr.mergeable_state === "dirty") {
    throw new ToolError(
      "CONFLICT",
      `Pull request #${pr.number} has merge conflicts (mergeable_state: ${pr.mergeable_state ?? "unknown"}).`,
      `Resolve merge conflicts on "${pr.head.ref}" and push before requesting merge approval.`,
    );
  }

  const warnings: string[] = [];

  // 1) CI gate: check runs + workflow runs on pr.head.sha
  const ci = await getCiChecks(gh, {
    repo: target.fullName,
    ref: pr.head.sha,
    include_logs: false,
  });
  const ciStatus = String(ci.status ?? "none");
  const ciChecks = (ci.checks ?? []) as Array<{ name: string; status: string; conclusion: string | null }>;
  const ciRuns = (ci.workflow_runs ?? []) as Array<{ name: string; status: string | null; conclusion: string | null }>;

  let ciGate: Record<string, unknown>;
  if (ciStatus === "permission_missing") {
    const warnMsg = "CI check gate skipped: GITHUB_TOKEN lacks Checks: Read / Actions: Read.";
    warnings.push(warnMsg);
    ciGate = { status: "warning", message: warnMsg };
  } else if (ciStatus === "failure") {
    const failedNames = [
      ...ciChecks.filter((c) => ["failure", "timed_out", "action_required"].includes(c.conclusion ?? "")).map((c) => c.name),
      ...ciRuns.filter((r) => ["failure", "timed_out", "action_required"].includes(r.conclusion ?? "")).map((r) => r.name),
    ];
    throw new ToolError(
      "CONFLICT",
      `CI checks failed for commit ${pr.head.sha.slice(0, 7)}${failedNames.length ? `: ${failedNames.join(", ")}` : ""}.`,
      "Call get_ci_checks for details, fix the failures, and push before requesting merge approval.",
    );
  } else if (ciStatus === "pending") {
    const pendingNames = [
      ...ciChecks.filter((c) => c.status !== "completed").map((c) => c.name),
      ...ciRuns.filter((r) => r.status !== "completed").map((r) => r.name),
    ];
    throw new ToolError(
      "CONFLICT",
      `CI checks are still running for commit ${pr.head.sha.slice(0, 7)}${pendingNames.length ? `: ${pendingNames.join(", ")}` : ""}.`,
      "Wait for CI checks to finish and retry merge_pr.",
    );
  } else {
    ciGate = {
      status: ciStatus,
      checks_count: ciChecks.length,
      workflow_runs_count: ciRuns.length,
    };
  }

  // 2) Vercel preview gate: require READY when Vercel is connected and repo has a matched project
  const config = resolveRuntimeConfig();
  let vercelGate: Record<string, unknown> = { status: "skipped", reason: "Vercel not connected" };

  if (config.capabilities.vercelConnected) {
    let hasProject = false;
    try {
      await resolveVercelProjectId(target.fullName);
      hasProject = true;
    } catch (e) {
      if (e instanceof ToolError && e.code === "NOT_FOUND") {
        const warnMsg = `Vercel preview gate skipped: no Vercel project linked to ${target.fullName}.`;
        warnings.push(warnMsg);
        vercelGate = { status: "warning", message: warnMsg };
      } else {
        throw e;
      }
    }

    if (hasProject) {
      const preview = await watchPreviewDeployment({
        repo: target.fullName,
        commit_sha: pr.head.sha,
        wait_seconds: 0,
      });
      const previewState = typeof preview.state === "string" ? preview.state : undefined;
      if (preview.found === false || !previewState) {
        throw new ToolError(
          "CONFLICT",
          `No Vercel preview deployment found yet for commit ${pr.head.sha.slice(0, 7)}.`,
          "Call get_preview_deployment until state is READY before calling merge_pr.",
        );
      }
      if (previewState !== "READY") {
        throw new ToolError(
          "CONFLICT",
          `Vercel preview deployment for commit ${pr.head.sha.slice(0, 7)} is "${previewState}" (must be READY before merge).`,
          previewState === "ERROR"
            ? "Call get_build_logs to inspect and fix the build error first."
            : "Wait with get_preview_deployment until state becomes READY, then re-run merge_pr.",
        );
      }
      vercelGate = {
        status: "READY",
        preview_url: preview.url ?? null,
        deployment_id: preview.deployment_id ?? null,
      };
    }
  }

  const challenge = signMergeChallenge({
    repo: target.fullName,
    pr_number: pr.number,
    head_sha: pr.head.sha,
    merge_method: mergeMethod,
    delete_branch_after_merge: deleteBranchAfterMerge,
  });

  const base = resolvePublicBaseUrl(args.requestOrigin);
  const approveUrl = `${base}/merge?challenge=${encodeURIComponent(challenge)}`;

  return {
    status: "approval_required",
    approve_url: approveUrl,
    expires_in_seconds: MERGE_CHALLENGE_TTL_SECONDS,
    pr: {
      number: pr.number,
      title: pr.title,
      url: pr.html_url,
      head: pr.head.ref,
      base: pr.base.ref,
      head_sha: pr.head.sha,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changed_files: pr.changed_files ?? 0,
    },
    gates: {
      ci: ciGate,
      vercel: vercelGate,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    next_step:
      "Send approve_url to the human. Merging requires a DASHBOARD_PASSWORD-authenticated click on the Kodex dashboard.",
  };
}

export async function executeConfirmedMerge(
  gh: GH,
  challenge: MergeChallengePayload,
): Promise<{
  repo: string;
  pr_number: number;
  pr_url: string;
  merge_sha: string | null;
  message: string;
  branch_deleted: boolean;
  warnings: string[];
}> {
  if (!env.ALLOW_MERGE) {
    throw new ToolError(
      "NOT_CONFIGURED",
      "Merging is disabled (ALLOW_MERGE is not 'true').",
    );
  }

  const target = requireRepo(challenge.repo);
  const { owner, repo } = target;
  const { data: pr } = await gh.rest.pulls.get({
    owner,
    repo,
    pull_number: challenge.pr_number,
  });

  if (pr.merged) {
    throw new ToolError("CONFLICT", `Pull request #${pr.number} is already merged.`);
  }
  if (pr.state !== "open") {
    throw new ToolError("CONFLICT", `Pull request #${pr.number} is closed.`);
  }
  if (pr.head.sha !== challenge.head_sha) {
    throw new ToolError(
      "CONFLICT",
      `PR head changed from ${challenge.head_sha.slice(0, 7)} to ${pr.head.sha.slice(0, 7)} after this approval link was issued. Ask the AI to re-run merge_pr.`,
    );
  }

  let mergeRes: Awaited<ReturnType<GH["rest"]["pulls"]["merge"]>>;
  try {
    mergeRes = await gh.rest.pulls.merge({
      owner,
      repo,
      pull_number: challenge.pr_number,
      sha: challenge.head_sha,
      merge_method: challenge.merge_method,
    });
  } catch (e) {
    if (httpStatus(e) === 409 || httpStatus(e) === 422) {
      throw new ToolError(
        "CONFLICT",
        `GitHub rejected the merge (head SHA mismatch or branch conflict): ${e instanceof Error ? e.message : ""}`,
        "Ask the AI to re-check PR status and re-run merge_pr.",
      );
    }
    throw toToolError(e, `merging pull request #${challenge.pr_number}`);
  }

  const warnings: string[] = [];
  let branchDeleted = false;
  if (challenge.delete_branch_after_merge) {
    try {
      const defaultBranch = await repoDefaultBranch(gh, target);
      const safeHead = assertBranchAllowed(pr.head.ref, defaultBranch);
      await gh.rest.git.deleteRef({ owner, repo, ref: `heads/${safeHead}` });
      branchDeleted = true;
    } catch (e) {
      warnings.push(
        `PR merged, but failed to delete branch "${pr.head.ref}": ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  return {
    repo: target.fullName,
    pr_number: challenge.pr_number,
    pr_url: pr.html_url,
    merge_sha: mergeRes.data.sha ?? null,
    message: mergeRes.data.message ?? "Pull Request successfully merged",
    branch_deleted: branchDeleted,
    warnings,
  };
}
