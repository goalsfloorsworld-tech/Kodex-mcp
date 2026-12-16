import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { validateCommitFiles } from "@/lib/github/commit";
import { ToolError } from "@/lib/mcp/errors";
import { LEDGER_BRANCH } from "@/lib/config/constants";
import { __LEDGER_BRANCH, ensureLedgerBranch } from "@/lib/github/branch";
import type { GH } from "@/lib/github/client";

describe("commit validation", () => {
  it("rejects an upsert with no content", () => {
    expect(() => validateCommitFiles([{ path: "a.ts" }])).toThrow(ToolError);
  });

  it("accepts a delete with no content", () => {
    expect(() => validateCommitFiles([{ path: "a.ts", operation: "delete" }])).not.toThrow();
  });

  it("rejects an empty file list", () => {
    expect(() => validateCommitFiles([])).toThrow(ToolError);
  });

  it("rejects more than 60 files", () => {
    const files = Array.from({ length: 61 }, (_, i) => ({ path: `f${i}.ts`, content: "x" }));
    expect(() => validateCommitFiles(files)).toThrow(ToolError);
  });

  it("rejects an oversized file", () => {
    expect(() => validateCommitFiles([{ path: "big.ts", content: "x".repeat(1_000_001) }]))
      .toThrow(ToolError);
  });

  it("warns, rather than fails, on a duplicate path", () => {
    const warnings = validateCommitFiles([
      { path: "a.ts", content: "1" },
      { path: "a.ts", content: "2" },
    ]);
    expect(warnings.join(" ")).toContain("appears more than once");
  });

  it("refuses the whole commit when any file contains a secret", () => {
    expect(() =>
      validateCommitFiles([
        { path: "ok.ts", content: "export const a = 1;" },
        { path: "bad.ts", content: 'const k = "AKIAIOSFODNN7EXAMPLE";' },
      ]),
    ).toThrow(ToolError);
  });

  it("still refuses protected and secret paths at the validation step", () => {
    expect(() => validateCommitFiles([{ path: ".env.local", content: "A=1" }])).toThrow(ToolError);
    expect(() => validateCommitFiles([{ path: ".github/workflows/ci.yml", content: "on: push" }]))
      .toThrow(ToolError);
  });
});

/**
 * The single most destructive mistake available in the Git Data API: a tree
 * created without `base_tree` contains ONLY the listed files, which deletes
 * every other file in the repository.
 */
describe("base_tree invariant", () => {
  it("commit.ts asserts base_tree before creating a tree", async () => {
    const src = await readFile("lib/github/commit.ts", "utf8");
    expect(src).toContain("function assertBaseTree");
    expect(src).toContain("would delete every file in the repository");
    expect(src).toContain("assertBaseTree(baseTreeSha)");
    // The assertion must run BEFORE createTree.
    expect(src.indexOf("assertBaseTree(baseTreeSha)"))
      .toBeLessThan(src.indexOf("gh.rest.git.createTree"));
  });

  it("commit.ts never creates a parentless commit", async () => {
    const src = await readFile("lib/github/commit.ts", "utf8");
    expect(src).not.toMatch(/parents:\s*\[\s*\]/);
  });

  it("the only parentless commit lives in branch.ts, aimed at a constant branch", async () => {
    const src = await readFile("lib/github/branch.ts", "utf8");
    expect(src).toMatch(/parents:\s*\[\s*\]/);
    expect(src).toContain("ensureLedgerBranch");
    // No branch parameter: the helper cannot be aimed at anything else.
    expect(src).toMatch(/export async function ensureLedgerBranch\(gh: GH/);
    expect(src).not.toMatch(/export async function ensureLedgerBranch\([^)]*branch/);
    expect(src).toContain("LEDGER_BRANCH");
    expect(__LEDGER_BRANCH).toBe(LEDGER_BRANCH);
    expect(LEDGER_BRANCH).toBe("kodex/sessions");
  });

  it("no other module creates a parentless commit", async () => {
    const { readdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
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
      if (f.replace(/\\/g, "/").endsWith("lib/github/branch.ts")) continue;
      const src = await readFile(f, "utf8");
      expect(src, `${f} must not create a parentless commit`).not.toMatch(/parents:\s*\[\s*\]/);
    }
  });
});

/** Ledger writes must never trigger a build. */
describe("ledger commits carry [skip ci]", () => {
  it("every automated ledger commit message ends with [skip ci]", async () => {
    const ledger = await readFile("lib/db/ledger.ts", "utf8");
    expect(ledger).toContain("${SKIP_CI}");
    expect(ledger).toContain("chore(kodex): sandbox ledger");

    const branch = await readFile("lib/github/branch.ts", "utf8");
    expect(branch).toContain("initialise sandbox ledger branch ${SKIP_CI}");
  });

  it("ensureLedgerBranch creates a non-empty root tree with parents: [] and [skip ci]", async () => {
    const createTree = vi.fn().mockResolvedValue({ data: { sha: "tree_root_sha" } });
    const createCommit = vi.fn().mockResolvedValue({ data: { sha: "commit_root_sha" } });
    const createRef = vi.fn().mockResolvedValue({});
    const gh = {
      rest: {
        git: {
          getRef: vi.fn().mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 })),
          createTree,
          createCommit,
          createRef,
        },
      },
    } as unknown as GH;

    await ensureLedgerBranch(gh, { owner: "acme", repo: "app", fullName: "acme/app" });

    expect(createTree).toHaveBeenCalledWith(
      expect.objectContaining({
        tree: expect.arrayContaining([expect.objectContaining({ path: ".kodex/README.md" })]),
      }),
    );
    expect(createCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        parents: [],
        message: expect.stringContaining("[skip ci]"),
      }),
    );
    expect(createRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: `refs/heads/${LEDGER_BRANCH}` }),
    );
  });
});
