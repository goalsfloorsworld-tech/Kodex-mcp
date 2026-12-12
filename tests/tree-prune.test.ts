import { describe, expect, it } from "vitest";
import {
  detectFrameworks, detectPackageManager, globToRegExp, isIgnoredTreePath,
  rollupToBudget, sortPaths,
} from "@/lib/github/tree";
import { IGNORED_DIRS, NEVER_IGNORED_DIRS } from "@/lib/config/constants";

describe("tree pruning", () => {
  const IGNORED = [
    "node_modules/react/index.js",
    "node_modules/@scope/pkg/dist/a.js",
    ".next/server/app/page.js",
    ".vercel/output/functions/x.func/index.js",
    "dist/bundle.js",
    "build/main.css",
    "coverage/lcov-report/index.html",
    ".turbo/cache/x",
    "target/debug/app",
    "__pycache__/mod.pyc",
    ".venv/lib/python3.12/site-packages/x.py",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "Cargo.lock",
    "go.sum",
    ".DS_Store",
    "next-env.d.ts",
  ];
  for (const p of IGNORED) {
    it(`prunes "${p}"`, () => expect(isIgnoredTreePath(p)).toBe(true));
  }

  const KEPT = [
    "app/page.tsx", "lib/db/client.ts", "package.json", "README.md",
    "supabase/migrations/0001_init.sql", "prisma/schema.prisma", "next.config.ts",
  ];
  for (const p of KEPT) {
    it(`keeps "${p}"`, () => expect(isIgnoredTreePath(p)).toBe(false));
  }
});

describe("ai/ workspace visibility", () => {
  it("never prunes the ai/ workspace", () => {
    for (const p of [
      "ai/claude/handoff.md",
      "ai/gemini/handoff.md",
      "ai/cursor/db/20261211T120000_add_orders.sql",
      "ai/vscode/db/0001.sql",
    ]) {
      expect(isIgnoredTreePath(p), p).toBe(false);
    }
  });

  it("never prunes schema directories either", () => {
    for (const p of ["supabase/migrations/x.sql", "prisma/migrations/a/migration.sql", "drizzle/0000.sql", "migrations/001.sql"]) {
      expect(isIgnoredTreePath(p), p).toBe(false);
    }
  });

  it("NEVER_IGNORED_DIRS and IGNORED_DIRS do not overlap", () => {
    for (const d of NEVER_IGNORED_DIRS) {
      expect(IGNORED_DIRS.has(d), d).toBe(false);
    }
  });

  it("a NEVER_IGNORED top level wins even with a colliding inner segment", () => {
    // `ai/dist/...` is in the workspace, so it stays visible.
    expect(isIgnoredTreePath("ai/dist/notes.md")).toBe(false);
    // ...but the same directory elsewhere is still pruned.
    expect(isIgnoredTreePath("web/dist/notes.md")).toBe(true);
  });

  it("sorts ai/ and schema files near the top so the model sees them first", () => {
    const sorted = [
      "zzz/last.ts", "ai/claude/handoff.md", "package.json", "supabase/migrations/1.sql", "app/page.tsx",
    ].sort(sortPaths);
    expect(sorted[0]).toBe("package.json");
    expect(sorted[1]).toBe("ai/claude/handoff.md");
    expect(sorted[2]).toBe("supabase/migrations/1.sql");
  });
});

describe("rollup to budget", () => {
  it("returns the list unchanged when it already fits", () => {
    const paths = ["a.ts", "b.ts"];
    expect(rollupToBudget(paths, 10).lines).toEqual(paths);
    expect(rollupToBudget(paths, 10).rolledUp).toBe(0);
  });

  it("collapses the biggest directory first and stays within budget", () => {
    const paths = [
      ...Array.from({ length: 40 }, (_, i) => `components/ui/c${i}.tsx`),
      ...Array.from({ length: 5 }, (_, i) => `lib/x${i}.ts`),
      "package.json",
    ];
    const { lines, rolledUp } = rollupToBudget(paths, 20);
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(rolledUp).toBeGreaterThan(0);
    expect(lines.some((l) => l.includes("[rollup: 40 files]"))).toBe(true);
    expect(lines).toContain("package.json");
  });

  it("never rolls up a directory with fewer than three members", () => {
    const paths = [...Array.from({ length: 30 }, (_, i) => `big/f${i}.ts`), "a/one.ts", "a/two.ts"];
    const { lines } = rollupToBudget(paths, 10);
    expect(lines.some((l) => l.startsWith("a/  [rollup"))).toBe(false);
  });
});

describe("glob matching", () => {
  it("** crosses separators and * does not", () => {
    expect(globToRegExp("**/*.ts").test("a/b/c.ts")).toBe(true);
    expect(globToRegExp("*.ts").test("a/b.ts")).toBe(false);
    expect(globToRegExp("supabase/**").test("supabase/migrations/1.sql")).toBe(true);
    expect(globToRegExp("ai/**/handoff.md").test("ai/claude/handoff.md")).toBe(true);
  });
});

describe("framework and package-manager detection", () => {
  it("detects a Next.js + Supabase + Tailwind repo", () => {
    const hints = detectFrameworks([
      "next.config.ts", "supabase/migrations/1.sql", "tailwind.config.ts", "app/page.tsx",
    ]);
    expect(hints).toContain("nextjs");
    expect(hints).toContain("supabase");
    expect(hints).toContain("tailwind");
  });

  it("detects the package manager from the lockfile", () => {
    expect(detectPackageManager(["pnpm-lock.yaml"])).toBe("pnpm");
    expect(detectPackageManager(["yarn.lock"])).toBe("yarn");
    expect(detectPackageManager(["bun.lockb"])).toBe("bun");
    expect(detectPackageManager(["package-lock.json"])).toBe("npm");
    expect(detectPackageManager(["package.json"])).toBeUndefined();
  });
});
