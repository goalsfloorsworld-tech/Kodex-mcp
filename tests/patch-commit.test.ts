import { afterEach, describe, expect, it, vi } from "vitest";
import { type GH } from "@/lib/github/client";
import { applyPatches, commitMultipleFiles, validateCommitFiles } from "@/lib/github/commit";
import { readFilesBatch } from "@/lib/github/files";
import { parseHandoffMarkdown, readAiHandoffs } from "@/lib/github/handoffs";
import { isTestFixturePath } from "@/lib/guards/redact";
import { ToolError } from "@/lib/mcp/errors";
import { ok } from "@/lib/mcp/respond";

afterEach(() => {
  delete process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_REPO;
  vi.restoreAllMocks();
});

describe("applyPatches & validateCommitFiles", () => {
  it("applies sequential multi-hunk patches on a single file", () => {
    const original = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
    const patched = applyPatches(
      original,
      [
        { search: "const a = 1;", replace: "const a = 10;" },
        { search: "const c = 3;", replace: "const c = 30;" },
      ],
      "src/index.ts",
      "claude/test",
    );
    expect(patched).toBe("const a = 10;\nconst b = 2;\nconst c = 30;\n");
  });

  it("preserves CRLF line endings even when patches use LF", () => {
    const original = "line1\r\nline2\r\nline3\r\n";
    const patched = applyPatches(
      original,
      [{ search: "line1\nline2", replace: "line1\nupdated" }],
      "win.ts",
      "claude/test",
    );
    expect(patched).toBe("line1\r\nupdated\r\nline3\r\n");
  });

  it("throws CONFLICT on 0 matches", () => {
    expect(() =>
      applyPatches("alpha\nbeta\n", [{ search: "gamma", replace: "delta" }], "a.ts", "claude/test"),
    ).toThrowError(ToolError);
    try {
      applyPatches("alpha\nbeta\n", [{ search: "gamma", replace: "delta" }], "a.ts", "claude/test");
    } catch (e) {
      expect((e as ToolError).code).toBe("CONFLICT");
      expect((e as ToolError).message).toContain("search block not found");
    }
  });

  it("throws VALIDATION when search block matches multiple locations", () => {
    const content = "return null;\n// mid\nreturn null;\n";
    try {
      applyPatches(content, [{ search: "return null;", replace: "return 1;" }], "dup.ts", "claude/test");
      expect.fail("Expected VALIDATION");
    } catch (e) {
      expect((e as ToolError).code).toBe("VALIDATION");
      expect((e as ToolError).message).toContain("matched 2 locations");
    }
  });

  it("rejects duplicate paths when operation:'patch' is used", () => {
    expect(() =>
      validateCommitFiles([
        { path: "a.ts", operation: "patch", patches: [{ search: "x", replace: "y" }] },
        { path: "a.ts", operation: "patch", patches: [{ search: "y", replace: "z" }] },
      ]),
    ).toThrowError(ToolError);

    expect(() =>
      validateCommitFiles([
        { path: "a.ts", operation: "upsert", content: "1" },
        { path: "a.ts", operation: "patch", patches: [{ search: "1", replace: "2" }] },
      ]),
    ).toThrowError(ToolError);
  });

  it("rejects patch entries that also pass content or omit patches", () => {
    expect(() =>
      validateCommitFiles([{ path: "a.ts", operation: "patch", content: "x", patches: [{ search: "a", replace: "b" }] }]),
    ).toThrowError(ToolError);
    expect(() => validateCommitFiles([{ path: "a.ts", operation: "patch" }])).toThrowError(ToolError);
  });
});

describe("commitMultipleFiles patch end-to-end with mocked GitHub API", () => {
  function mockCommitGh(fileMap: Record<string, string>) {
    const createBlob = vi.fn().mockResolvedValue({ data: { sha: "blob_sha_123" } });
    const createTree = vi.fn().mockResolvedValue({ data: { sha: "new_tree_sha" } });
    const createCommit = vi.fn().mockResolvedValue({ data: { sha: "new_commit_sha_1234567" } });
    const updateRef = vi.fn().mockResolvedValue({});

    const gh = {
      rest: {
        repos: {
          get: vi.fn().mockResolvedValue({ data: { default_branch: "main" } }),
          getContent: vi.fn().mockImplementation(async ({ path }: { path: string }) => {
            if (!(path in fileMap)) {
              throw Object.assign(new Error("Not Found"), { status: 404 });
            }
            return {
              data: {
                type: "file",
                sha: "old_blob_sha",
                size: Buffer.byteLength(fileMap[path]!, "utf8"),
                encoding: "base64",
                content: Buffer.from(fileMap[path]!, "utf8").toString("base64"),
              },
            };
          }),
        },
        git: {
          getRef: vi.fn().mockResolvedValue({ data: { object: { sha: "head_sha_1234567" } } }),
          getCommit: vi.fn().mockResolvedValue({ data: { tree: { sha: "base_tree_sha_1234567" } } }),
          getTree: vi.fn().mockResolvedValue({ data: { tree: [{ path: "app.ts", sha: "different_sha" }] } }),
          createBlob,
          createTree,
          createCommit,
          updateRef,
        },
      },
    } as unknown as GH;

    return { gh, createBlob, createTree, createCommit, updateRef };
  }

  it("patches an existing file atomically via base_tree", async () => {
    const { gh, createBlob, createTree, updateRef } = mockCommitGh({
      "src/app.ts": "export const version = 1;\nexport const name = 'kodex';\n",
    });

    const res = await commitMultipleFiles(gh, {
      repo: "acme/app",
      branch: "claude/bump",
      message: "chore: bump version",
      files: [
        {
          path: "src/app.ts",
          operation: "patch",
          patches: [{ search: "export const version = 1;", replace: "export const version = 2;" }],
        },
      ],
    });

    expect(res.commit_sha).toBe("new_commit_sha_1234567");
    expect(createBlob).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "export const version = 2;\nexport const name = 'kodex';\n",
      }),
    );
    expect(createTree).toHaveBeenCalledWith(
      expect.objectContaining({ base_tree: "base_tree_sha_1234567" }),
    );
    expect(updateRef).toHaveBeenCalled();
  });

  it("rejects missing target file with NOT_FOUND before creating blobs", async () => {
    const { gh, createBlob, updateRef } = mockCommitGh({});
    await expect(
      commitMultipleFiles(gh, {
        repo: "acme/app",
        branch: "claude/missing",
        message: "patch missing",
        files: [{ path: "missing.ts", operation: "patch", patches: [{ search: "a", replace: "b" }] }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(createBlob).not.toHaveBeenCalled();
    expect(updateRef).not.toHaveBeenCalled();
  });

  it("rejects a secret assembled across a hunk boundary before creating blobs", async () => {
    const { gh, createBlob, createTree, updateRef } = mockCommitGh({
      "src/key.ts": 'const k = "AKIAIOSFODNN7";\n',
    });

    await expect(
      commitMultipleFiles(gh, {
        repo: "acme/app",
        branch: "claude/leak",
        message: "assemble key",
        files: [
          {
            path: "src/key.ts",
            operation: "patch",
            patches: [{ search: 'NN7";', replace: 'NN7EXAMPLE";' }],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "BLOCKED_PATH" });

    expect(createBlob).not.toHaveBeenCalled();
    expect(createTree).not.toHaveBeenCalled();
    expect(updateRef).not.toHaveBeenCalled();
  });
});

describe("selective heuristic redaction for test fixtures in read_files_batch", () => {
  it("detects test/fixture paths accurately", () => {
    expect(isTestFixturePath("tests/commit.test.ts")).toBe(true);
    expect(isTestFixturePath("src/__tests__/auth.ts")).toBe(true);
    expect(isTestFixturePath("fixtures/sample.ts")).toBe(true);
    expect(isTestFixturePath("lib/config/env.ts")).toBe(false);
    expect(isTestFixturePath("app/api/mcp/route.ts")).toBe(false);
  });

  it("preserves dummy test literals in test files while STILL redacting real env secrets everywhere", async () => {
    process.env.GITHUB_TOKEN = "github_pat_11REALSERVERSECRET000000000000000000000000000000000000";

    const gh = {
      rest: {
        repos: {
          getContent: vi.fn().mockImplementation(async ({ path }: { path: string }) => {
            const content =
              path === "tests/commit.test.ts"
                ? `const dummy = "AKIAIOSFODNN7EXAMPLE";\nconst real = "${process.env.GITHUB_TOKEN}";\n`
                : `const heuristic = "AKIAIOSFODNN7EXAMPLE";\n`;
            return {
              data: {
                type: "file",
                sha: "sha_1",
                size: content.length,
                encoding: "base64",
                content: Buffer.from(content, "utf8").toString("base64"),
              },
            };
          }),
        },
      },
    } as unknown as GH;

    const batch = await readFilesBatch(gh, {
      repo: "acme/app",
      paths: ["tests/commit.test.ts", "lib/prod.ts"],
      include_line_numbers: false,
    });

    const toolRes = ok(batch as unknown as Record<string, unknown>, {
      preserveTestFixtureContent: true,
    });
    const parsed = JSON.parse(toolRes.content[0]!.text) as {
      files: Array<{ path: string; content: string }>;
      warnings?: string[];
    };

    const testFile = parsed.files.find((f) => f.path === "tests/commit.test.ts")!;
    const prodFile = parsed.files.find((f) => f.path === "lib/prod.ts")!;

    expect(testFile.content).toContain("AKIAIOSFODNN7EXAMPLE");
    expect(testFile.content).toContain("[REDACTED:GITHUB_TOKEN]");
    expect(testFile.content).not.toContain(process.env.GITHUB_TOKEN);

    // Non-test files still redact dummy token shapes strictly.
    expect(prodFile.content).toContain("[REDACTED]");
    expect(prodFile.content).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(parsed.warnings?.[0]).toContain("Heuristic token-shape redaction was relaxed");
  });
});

describe("read_ai_handoffs", () => {
  it("parses structured sections and caps lines at 150", () => {
    const md = [
      "# Handoff — claude",
      "_updated 2026-12-16T10:00:00Z · branch `claude/add-billing`_",
      "",
      "## Objective",
      "Add Stripe checkout.",
      "",
      "## Next steps",
      "1. Run migration.",
    ].join("\n");

    const parsed = parseHandoffMarkdown(md);
    expect(parsed.updated).toBe("2026-12-16T10:00:00Z");
    expect(parsed.branch).toBe("claude/add-billing");
    expect(parsed.sections.objective).toBe("Add Stripe checkout.");
    expect(parsed.sections.next_steps).toBe("1. Run migration.");
    expect(parsed.truncated).toBe(false);

    const longMd = Array.from({ length: 160 }, (_, i) => `line ${i + 1}`).join("\n");
    expect(parseHandoffMarkdown(longMd).truncated).toBe(true);
  });

  it("discovers handoffs and migrations across assistants and respects ai_name filter + 10-assistant cap", async () => {
    const treeEntries = [
      ...Array.from({ length: 12 }, (_, i) => ({
        path: `ai/bot${String(i).padStart(2, "0")}/handoff.md`,
        type: "blob",
        size: 120,
      })),
      { path: "ai/bot00/db/20261216_init.sql", type: "blob", size: 256 },
    ];

    const gh = {
      rest: {
        repos: {
          get: vi.fn().mockResolvedValue({ data: { default_branch: "main" } }),
          getCommit: vi.fn().mockResolvedValue({ data: { commit: { tree: { sha: "tree_1" } } } }),
          getContent: vi.fn().mockImplementation(async ({ path }: { path: string }) => {
            const md = `# Handoff\n_updated 2026-12-16T11:00:00Z · branch \`${path.split("/")[1]}/work\`_\n\n## Objective\nTask for ${path}`;
            return {
              data: {
                encoding: "base64",
                content: Buffer.from(md, "utf8").toString("base64"),
              },
            };
          }),
        },
        git: {
          getTree: vi.fn().mockResolvedValue({ data: { truncated: false, tree: treeEntries } }),
        },
      },
    } as unknown as GH;

    const all = await readAiHandoffs(gh, { repo: "acme/app" });
    expect(all.assistants).toHaveLength(10);
    expect(all.assistants[0]?.ai_name).toBe("bot00");
    expect(all.assistants[0]?.migrations).toEqual([{ path: "ai/bot00/db/20261216_init.sql", bytes: 256 }]);
    expect(all.warnings?.[0]).toContain("returning the first 10");

    const filtered = await readAiHandoffs(gh, { repo: "acme/app", ai_name: "bot05" });
    expect(filtered.assistants).toHaveLength(1);
    expect(filtered.assistants[0]?.ai_name).toBe("bot05");
  });
});
