import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRuntimeConfig } from "@/lib/config/runtime";
import { __resetGithubCacheForTests, type GH } from "@/lib/github/client";
import {
  executeConfirmedMerge,
  requestMergeApproval,
  signMergeChallenge,
  verifyMergeChallenge,
} from "@/lib/github/merge-gate";
import { createOrMergePr } from "@/lib/github/pr";
import { getActiveTools, registerTools } from "@/lib/mcp/register";
import { createOrMergePrTool, mergePrTool } from "@/lib/tools/github-tools";

const SECRET = "a".repeat(64);
const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";
const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  process.env.MCP_AUTH_SECRET = SECRET;
  process.env.GITHUB_TOKEN = "ghp_test_token_1234567890abcdef";
  process.env.ALLOW_MERGE = "true";
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  __resetGithubCacheForTests();
  vi.restoreAllMocks();
  for (const k of [
    "MCP_AUTH_SECRET",
    "GITHUB_TOKEN",
    "GITHUB_REPO",
    "KODEX_VERCEL_TOKEN",
    "KODEX_VERCEL_PROJECT_ID",
    "ALLOW_MERGE",
    "VERCEL_PROJECT_PRODUCTION_URL",
    "VERCEL_URL",
  ]) {
    delete process.env[k];
  }
});

function makePrMock(overrides: Record<string, unknown> = {}) {
  return {
    number: 42,
    title: "feat: safe merge",
    html_url: "https://github.com/acme/app/pull/42",
    state: "open",
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    head: { ref: "claude/safe-merge", sha: SHA_1 },
    base: { ref: "main" },
    additions: 120,
    deletions: 15,
    changed_files: 4,
    ...overrides,
  };
}

function makeGhForGate(opts: {
  pr?: Record<string, unknown>;
  checkRuns?: Array<Record<string, unknown>>;
  workflowRuns?: Array<Record<string, unknown>>;
  ci403?: boolean;
  mergeMock?: ReturnType<typeof vi.fn>;
  deleteRefMock?: ReturnType<typeof vi.fn>;
} = {}) {
  const err403 = Object.assign(new Error("Resource not accessible by personal access token"), { status: 403 });
  const prData = makePrMock(opts.pr);

  return {
    rest: {
      repos: {
        get: vi.fn().mockResolvedValue({ data: { default_branch: "main" } }),
        getCommit: vi.fn().mockResolvedValue({ data: { sha: prData.head.sha } }),
      },
      pulls: {
        get: vi.fn().mockResolvedValue({ data: prData }),
        list: vi.fn().mockResolvedValue({ data: [prData] }),
        merge: opts.mergeMock ?? vi.fn().mockResolvedValue({ data: { sha: SHA_2, message: "Merged" } }),
      },
      checks: {
        listForRef: opts.ci403
          ? vi.fn().mockRejectedValue(err403)
          : vi.fn().mockResolvedValue({
              data: {
                check_runs: opts.checkRuns ?? [
                  { id: 1, name: "CI", status: "completed", conclusion: "success", html_url: "https://gh/1", output: {} },
                ],
              },
            }),
        listAnnotations: vi.fn().mockResolvedValue({ data: [] }),
      },
      actions: {
        listWorkflowRunsForRepo: opts.ci403
          ? vi.fn().mockRejectedValue(err403)
          : vi.fn().mockResolvedValue({
              data: {
                workflow_runs: opts.workflowRuns ?? [
                  { id: 10, name: "CI", status: "completed", conclusion: "success", event: "pull_request", html_url: "https://gh/r10" },
                ],
              },
            }),
        listJobsForWorkflowRun: vi.fn().mockResolvedValue({ data: { jobs: [] } }),
      },
      git: {
        deleteRef: opts.deleteRefMock ?? vi.fn().mockResolvedValue({}),
      },
    },
  } as unknown as GH;
}

describe("HMAC merge challenge", () => {
  it("signs and verifies repo, pr_number, head_sha, and options", () => {
    const token = signMergeChallenge({
      repo: "acme/app",
      pr_number: 42,
      head_sha: SHA_1,
      merge_method: "squash",
      delete_branch_after_merge: true,
    });
    expect(token.startsWith("kodex_merge_v1.")).toBe(true);

    const parsed = verifyMergeChallenge(token);
    expect(parsed.repo).toBe("acme/app");
    expect(parsed.pr_number).toBe(42);
    expect(parsed.head_sha).toBe(SHA_1);
    expect(parsed.merge_method).toBe("squash");
    expect(parsed.delete_branch_after_merge).toBe(true);
  });

  it("rejects tampered payloads, wrong secrets, and expired tokens", () => {
    const token = signMergeChallenge({
      repo: "acme/app",
      pr_number: 42,
      head_sha: SHA_1,
      merge_method: "squash",
      delete_branch_after_merge: true,
    });
    const parts = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        repo: "acme/other",
        pr_number: 99,
        head_sha: SHA_1,
        merge_method: "squash",
        delete_branch_after_merge: true,
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
      "utf8",
    ).toString("base64url");

    expect(() => verifyMergeChallenge(`${parts[0]}.${tamperedPayload}.${parts[2]}`)).toThrow(/invalid|tampered/i);
    expect(() => verifyMergeChallenge(token, "b".repeat(64))).toThrow(/invalid|tampered/i);

    const expired = signMergeChallenge({
      repo: "acme/app",
      pr_number: 42,
      head_sha: SHA_1,
      merge_method: "squash",
      delete_branch_after_merge: true,
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    expect(() => verifyMergeChallenge(expired)).toThrow(/expired/i);
  });
});

describe("dynamic merge_pr exposure and create_or_merge_pr narrowing", () => {
  it("hides merge_pr when ALLOW_MERGE=false (18 tools) and exposes it with destructiveHint when ALLOW_MERGE=true (19 tools)", () => {
    process.env.KODEX_VERCEL_TOKEN = "vrc_test_token_1234567890abcdef";
    process.env.ALLOW_MERGE = "false";
    const cfgOff = resolveRuntimeConfig();
    expect(getActiveTools(cfgOff)).toHaveLength(18);
    expect(getActiveTools(cfgOff).map((t) => t.name)).not.toContain("merge_pr");

    process.env.ALLOW_MERGE = "true";
    const cfgOn = resolveRuntimeConfig();
    expect(getActiveTools(cfgOn)).toHaveLength(19);
    expect(getActiveTools(cfgOn).map((t) => t.name)).toContain("merge_pr");

    const configs = new Map<string, { annotations?: Record<string, unknown> }>();
    registerTools(
      {
        registerTool: ((name: string, cfg: { annotations?: Record<string, unknown> }) => {
          configs.set(name, cfg);
          return {} as never;
        }) as never,
      } as never,
      cfgOn,
    );
    expect(configs.get("merge_pr")?.annotations?.destructiveHint).toBe(true);
    expect(configs.get("create_or_merge_pr")?.annotations?.destructiveHint).toBe(false);
    expect(mergePrTool.config.annotations.destructiveHint).toBe(true);
  });

  it("rejects action='merge' in create_or_merge_pr schema and runtime handler", async () => {
    const parsed = createOrMergePrTool.config.inputSchema.safeParse({
      branch: "claude/test",
      action: "merge",
    });
    expect(parsed.success).toBe(false);

    const gh = makeGhForGate();
    await expect(
      createOrMergePr(gh, {
        repo: "acme/app",
        branch: "claude/test",
        action: "merge" as never,
      }),
    ).rejects.toThrow(/no longer merges/i);
  });
});

describe("pre-merge readiness gates and confirmed merge", () => {
  it("blocks draft and conflicting PRs", async () => {
    const draftGh = makeGhForGate({ pr: { draft: true } });
    await expect(requestMergeApproval(draftGh, { repo: "acme/app", pr_number: 42 })).rejects.toThrow(/draft/i);

    const dirtyGh = makeGhForGate({ pr: { mergeable: false, mergeable_state: "dirty" } });
    await expect(requestMergeApproval(dirtyGh, { repo: "acme/app", pr_number: 42 })).rejects.toThrow(/conflict/i);
  });

  it("blocks failing or pending CI checks", async () => {
    const failingGh = makeGhForGate({
      checkRuns: [{ id: 1, name: "vitest", status: "completed", conclusion: "failure", html_url: "https://gh/1", output: {} }],
    });
    await expect(requestMergeApproval(failingGh, { repo: "acme/app", pr_number: 42 })).rejects.toThrow(/CI checks failed/i);

    const pendingGh = makeGhForGate({
      checkRuns: [{ id: 1, name: "typecheck", status: "in_progress", conclusion: null, html_url: "https://gh/1", output: {} }],
    });
    await expect(requestMergeApproval(pendingGh, { repo: "acme/app", pr_number: 42 })).rejects.toThrow(/still running/i);
  });

  it("blocks errored or building Vercel preview when Vercel is connected", async () => {
    process.env.KODEX_VERCEL_TOKEN = "vrc_test_token_1234567890abcdef";
    process.env.KODEX_VERCEL_PROJECT_ID = "prj_123";
    const gh = makeGhForGate();

    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v9/projects")) {
        return new Response(JSON.stringify({ projects: [{ id: "prj_123", name: "app", link: { org: "acme", repo: "app" } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ deployments: [{ uid: "dpl_1", state: "ERROR", url: "bad.vercel.app", created: Date.now() }] }), { status: 200 });
    }) as unknown as typeof fetch;

    await expect(requestMergeApproval(gh, { repo: "acme/app", pr_number: 42 })).rejects.toThrow(/must be READY/i);
  });

  it("passes with warning on 403 CI permissions and mints approval_required challenge (never calls pulls.merge)", async () => {
    const mergeMock = vi.fn();
    const gh = makeGhForGate({ ci403: true, mergeMock });
    const res = await requestMergeApproval(gh, {
      repo: "acme/app",
      pr_number: 42,
      requestOrigin: "https://kodex.example.com",
    });

    expect(mergeMock).not.toHaveBeenCalled();
    expect(res.status).toBe("approval_required");
    expect(res.expires_in_seconds).toBe(600);
    expect(String(res.approve_url)).toMatch(/^https:\/\/kodex\.example\.com\/merge\?challenge=kodex_merge_v1\./);
    const gates = res.gates as { ci: { status: string }; warnings?: string[] };
    expect(gates.ci.status).toBe("warning");
    expect(gates.warnings?.[0]).toContain("Checks: Read");
  });

  it("executeConfirmedMerge passes sha: challenge.head_sha and refuses if PR head.sha drifted", async () => {
    const token = signMergeChallenge({
      repo: "acme/app",
      pr_number: 42,
      head_sha: SHA_1,
      merge_method: "squash",
      delete_branch_after_merge: true,
    });
    const challenge = verifyMergeChallenge(token);

    // 1) Refuses when head SHA drifted
    const driftedGh = makeGhForGate({ pr: { head: { ref: "claude/safe-merge", sha: SHA_2 } } });
    await expect(executeConfirmedMerge(driftedGh, challenge)).rejects.toThrow(/changed from/i);

    // 2) Passes exact head_sha to pulls.merge and cleans up head branch
    const mergeMock = vi.fn().mockResolvedValue({ data: { sha: SHA_2, message: "Pull Request successfully merged" } });
    const deleteRefMock = vi.fn().mockResolvedValue({});
    const okGh = makeGhForGate({ mergeMock, deleteRefMock });

    const out = await executeConfirmedMerge(okGh, challenge);
    expect(mergeMock).toHaveBeenCalledWith({
      owner: "acme",
      repo: "app",
      pull_number: 42,
      sha: SHA_1,
      merge_method: "squash",
    });
    expect(deleteRefMock).toHaveBeenCalledWith({
      owner: "acme",
      repo: "app",
      ref: "heads/claude/safe-merge",
    });
    expect(out.merge_sha).toBe(SHA_2);
    expect(out.branch_deleted).toBe(true);
  });
});
