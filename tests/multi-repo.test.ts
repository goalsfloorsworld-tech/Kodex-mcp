import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cacheFilePath,
  emptyLedger,
  ledgerHash,
  ledgerPath,
  readCachedLedger,
  writeCachedLedger,
} from "@/lib/db/ledger";
import {
  type GH,
  __resetGithubCacheForTests,
  parseRepoRef,
  resolveTargetRepo,
} from "@/lib/github/client";
import { createRepo, listRepos } from "@/lib/github/repos";
import { ToolError } from "@/lib/mcp/errors";
import {
  __resetVercelCacheForTests,
  getVercelRepoProjectMap,
  invalidateVercelProjectCache,
  resolveVercelProjectId,
} from "@/lib/vercel/client";

function mockGh(opts: {
  repos?: Array<{ full_name: string; default_branch?: string; private?: boolean; updated_at?: string; permissions?: { push?: boolean } }>;
  createImpl?: (args: unknown) => Promise<{ data: unknown }>;
}): GH {
  return {
    rest: {
      repos: {
        listForAuthenticatedUser: vi.fn().mockResolvedValue({ data: opts.repos ?? [] }),
        createForAuthenticatedUser: opts.createImpl ?? vi.fn(),
      },
    },
  } as unknown as GH;
}

beforeEach(() => {
  __resetGithubCacheForTests();
  __resetVercelCacheForTests();
  vi.restoreAllMocks();
  for (const k of [
    "GITHUB_TOKEN",
    "GITHUB_REPO",
    "KODEX_VERCEL_TOKEN",
    "KODEX_VERCEL_PROJECT_ID",
    "KODEX_VERCEL_TEAM_ID",
    "VERCEL_TOKEN",
    "VERCEL_PROJECT_ID",
  ]) {
    delete process.env[k];
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("multi-repo resolution (resolveTargetRepo)", () => {
  it("prefers explicit args.repo over GITHUB_REPO fallback", async () => {
    process.env.GITHUB_REPO = "acme/default-app";
    const resolved = await resolveTargetRepo("acme/other-app", mockGh({}));
    expect(resolved).toEqual({ owner: "acme", repo: "other-app", fullName: "acme/other-app" });
  });

  it("rejects malformed args.repo with VALIDATION error", async () => {
    await expect(resolveTargetRepo("https://github.com/acme/app", mockGh({}))).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(resolveTargetRepo("only-name", mockGh({}))).rejects.toMatchObject({
      code: "VALIDATION",
    });
    expect(parseRepoRef("../escape/repo")).toBeNull();
  });

  it("falls back to GITHUB_REPO when args.repo is omitted", async () => {
    process.env.GITHUB_REPO = "acme/fallback";
    const resolved = await resolveTargetRepo(undefined, mockGh({}));
    expect(resolved.fullName).toBe("acme/fallback");
  });

  it("auto-selects when token has push access to exactly 1 repository", async () => {
    const gh = mockGh({
      repos: [
        { full_name: "acme/read-only", permissions: { push: false } },
        { full_name: "acme/solo-app", permissions: { push: true } },
      ],
    });
    const resolved = await resolveTargetRepo(undefined, gh);
    expect(resolved.fullName).toBe("acme/solo-app");
  });

  it("fails with VALIDATION and instructs list_repos when multiple pushable repos exist", async () => {
    const gh = mockGh({
      repos: [
        { full_name: "acme/app-one", permissions: { push: true } },
        { full_name: "acme/app-two", permissions: { push: true } },
      ],
    });
    try {
      await resolveTargetRepo(undefined, gh);
      expect.fail("Expected VALIDATION error");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolError);
      expect((e as ToolError).code).toBe("VALIDATION");
      expect((e as ToolError).fix).toContain("list_repos");
    }
  });
});

describe("Vercel project auto-matching and cache invalidation", () => {
  it("ignores Vercel system VERCEL_TOKEN / VERCEL_PROJECT_ID and uses KODEX_VERCEL_* only", async () => {
    process.env.VERCEL_TOKEN = "system_reserved_token_1234567890";
    process.env.VERCEL_PROJECT_ID = "prj_system_reserved";
    const { resolveRuntimeConfig } = await import("@/lib/config/runtime");
    const cfg = resolveRuntimeConfig();
    expect(cfg.capabilities.vercelConnected).toBe(false);
    expect(cfg.vercelToken).toBeUndefined();
    expect(cfg.vercelProjectId).toBeUndefined();
  });

  it("matches owner/repo case-insensitively and caches for 5 minutes", async () => {
    process.env.KODEX_VERCEL_TOKEN = "v_tok_12345678901234567890";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          projects: [
            { id: "prj_alpha", name: "alpha-web", link: { type: "github", org: "AcmeOrg", repo: "Alpha-App" } },
            { id: "prj_unlinked", name: "manual-site" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const id = await resolveVercelProjectId("acmeorg/alpha-app");
    expect(id).toBe("prj_alpha");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second call hits module cache (no second fetch).
    const map = await getVercelRepoProjectMap();
    expect(map.get("acmeorg/alpha-app")?.name).toBe("alpha-web");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Invalidating forces a fresh fetch on next resolution.
    invalidateVercelProjectCache();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          projects: [
            { id: "prj_alpha_v2", name: "alpha-web-v2", link: { type: "github", org: "AcmeOrg", repo: "Alpha-App" } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    expect(await resolveVercelProjectId("acmeorg/alpha-app")).toBe("prj_alpha_v2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falls back to KODEX_VERCEL_PROJECT_ID only when no auto-matched project exists", async () => {
    process.env.KODEX_VERCEL_TOKEN = "v_tok_12345678901234567890";
    process.env.KODEX_VERCEL_PROJECT_ID = "prj_fallback";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ projects: [] }), { status: 200 }),
      ),
    );
    expect(await resolveVercelProjectId("acme/unlinked")).toBe("prj_fallback");
  });

  it("listRepos attaches auto-matched Vercel project info to pushable repos", async () => {
    process.env.KODEX_VERCEL_TOKEN = "v_tok_12345678901234567890";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            projects: [{ id: "prj_1", name: "storefront", link: { type: "github", org: "acme", repo: "storefront" } }],
          }),
          { status: 200 },
        ),
      ),
    );
    const gh = mockGh({
      repos: [
        { full_name: "acme/storefront", default_branch: "main", private: true, permissions: { push: true } },
        { full_name: "acme/api-only", default_branch: "main", private: true, permissions: { push: true } },
        { full_name: "acme/no-push", default_branch: "main", private: false, permissions: { push: false } },
      ],
    });
    const res = await listRepos(gh);
    expect(res.count).toBe(2);
    expect(res.repos[0]).toMatchObject({
      full_name: "acme/storefront",
      vercel_project_id: "prj_1",
      vercel_project_name: "storefront",
    });
    expect(res.repos[1]).toMatchObject({ full_name: "acme/api-only" });
    expect(res.repos[1]?.vercel_project_id).toBeUndefined();
  });
});

describe("per-repo DB ledger & /tmp cache isolation", () => {
  it("namespaces ledger paths, cache files, and hashes by repo", async () => {
    const sid = `test_iso_${Date.now()}`;
    expect(ledgerPath(sid, "acme/repo-a")).not.toBe(ledgerPath(sid, "acme/repo-b"));
    expect(cacheFilePath(sid, "acme/repo-a")).not.toBe(cacheFilePath(sid, "acme/repo-b"));

    const lA = emptyLedger(sid, "HEAD", { kind: "none", files: [], sha: "s1" }, "acme/repo-a");
    const lB = emptyLedger(sid, "HEAD", { kind: "none", files: [], sha: "s1" }, "acme/repo-b");
    expect(ledgerHash(lA)).not.toBe(ledgerHash(lB));

    await writeCachedLedger(lA);
    expect((await readCachedLedger(sid, "acme/repo-a"))?.repo_full_name).toBe("acme/repo-a");
    expect(await readCachedLedger(sid, "acme/repo-b")).toBeNull();

    await rm(join(tmpdir(), "kodex", "acme__repo-a"), { recursive: true, force: true });
  });
});

describe("create_repo", () => {
  it("creates GitHub repo + links Vercel project + invalidates Vercel cache", async () => {
    process.env.KODEX_VERCEL_TOKEN = "v_tok_12345678901234567890";
    const fetchMock = vi.fn()
      // First call primes cache
      .mockResolvedValueOnce(new Response(JSON.stringify({ projects: [] }), { status: 200 }))
      // Second call is POST /v10/projects
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "prj_new", name: "fresh-app" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await getVercelRepoProjectMap();

    const gh = mockGh({
      createImpl: vi.fn().mockResolvedValue({
        data: {
          full_name: "acme/fresh-app",
          html_url: "https://github.com/acme/fresh-app",
          default_branch: "main",
          private: true,
        },
      }),
    });

    const out = await createRepo(gh, { name: "fresh-app", link_vercel: true, framework: "nextjs" });
    expect(out.repo.full_name).toBe("acme/fresh-app");
    expect(out.vercel_project).toEqual({ id: "prj_new", name: "fresh-app" });
    expect(out.vercel_warning).toBeUndefined();
  });

  it("returns actionable NOT_CONFIGURED error on GitHub 403", async () => {
    const err = Object.assign(new Error("Resource not accessible by personal access token"), { status: 403 });
    const gh = mockGh({ createImpl: vi.fn().mockRejectedValue(err) });

    try {
      await createRepo(gh, { name: "blocked-app" });
      expect.fail("Expected NOT_CONFIGURED");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolError);
      expect((e as ToolError).code).toBe("NOT_CONFIGURED");
      expect((e as ToolError).fix).toContain("Only select repositories");
    }
  });

  it("succeeds partially with vercel_warning when Vercel linking fails", async () => {
    process.env.KODEX_VERCEL_TOKEN = "v_tok_12345678901234567890";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "GitHub app not installed" } }), { status: 400 })),
    );

    const gh = mockGh({
      createImpl: vi.fn().mockResolvedValue({
        data: {
          full_name: "acme/new-app",
          html_url: "https://github.com/acme/new-app",
          default_branch: "main",
          private: true,
        },
      }),
    });

    const out = await createRepo(gh, { name: "new-app", link_vercel: true });
    expect(out.repo.full_name).toBe("acme/new-app");
    expect(out.vercel_project).toBeUndefined();
    expect(out.vercel_warning).toContain("Vercel linking failed");
  });

  it("never exposes repo deletion anywhere in lib/", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const walk = async (dir: string): Promise<string[]> => {
      const out: string[] = [];
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) out.push(...(await walk(p)));
        else if (e.name.endsWith(".ts")) out.push(p);
      }
      return out;
    };
    for (const f of await walk("lib")) {
      const src = await readFile(f, "utf8");
      expect(src, `${f} must never delete repositories`).not.toMatch(/repos\.delete\b/);
    }
  });
});
