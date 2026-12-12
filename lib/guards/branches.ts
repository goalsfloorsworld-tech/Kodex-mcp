import { BUILTIN_PROTECTED_BRANCHES } from "@/lib/config/constants";
import { env } from "@/lib/config/env";
import { ToolError } from "@/lib/mcp/errors";

/** Minimal glob: `*` matches any run of characters within the name. */
export function matchGlob(value: string, pattern: string): boolean {
  if (!pattern.includes("*")) return value === pattern;
  const re = new RegExp(
    `^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`,
  );
  return re.test(value);
}

export function protectedPatterns(repoDefaultBranch?: string): string[] {
  const extra = env.PROTECTED_BRANCHES.split(",").map((s) => s.trim()).filter(Boolean);
  // PROTECTED_BRANCHES MERGES with the built-ins; it can never shrink the list.
  return [
    ...BUILTIN_PROTECTED_BRANCHES,
    ...extra,
    ...(repoDefaultBranch ? [repoDefaultBranch] : []),
  ];
}

/** Characters git itself refuses, plus the ones that let a name escape a ref path. */
export function assertValidBranchName(branch: string): string {
  const b = branch.trim().replace(/^refs\/heads\//, "");
  if (!b || b.length > 240) {
    throw new ToolError("VALIDATION", `Invalid branch name "${branch}".`,
      "Use 1-240 characters, e.g. 'add-billing'.");
  }
  if (
    /[\s~^:?*[\\\0]/.test(b) ||
    b.includes("..") ||
    b.startsWith("-") ||
    b.startsWith("/") ||
    b.endsWith("/") ||
    b.includes("//") ||
    b.endsWith(".lock") ||
    b.endsWith(".")
  ) {
    throw new ToolError("VALIDATION", `Branch name "${b}" contains illegal characters.`,
      "Use letters, digits, '-', '_', '.' and single '/' separators.");
  }
  return b;
}

/**
 * Hard refusal for protected branches. Runs on the FINAL resolved name, so an
 * `<ai_name>/` prefix can never smuggle a protected branch through.
 */
export function assertBranchAllowed(branch: string, repoDefaultBranch?: string): string {
  const b = assertValidBranchName(branch);
  const lower = b.toLowerCase();

  for (const p of protectedPatterns(repoDefaultBranch)) {
    if (matchGlob(lower, p.toLowerCase())) {
      throw new ToolError(
        "PROTECTED_BRANCH",
        `"${b}" is a protected branch. Kodex never writes to it.`,
        "Call create_branch to make a '<ai_name>/<slug>' branch (e.g. claude/add-billing), commit there, and open a PR.",
      );
    }
  }
  return b;
}

/** Non-throwing predicate, for callers that want to decide what to do. */
export function isProtectedBranch(branch: string, repoDefaultBranch?: string): boolean {
  const lower = branch.trim().replace(/^refs\/heads\//, "").toLowerCase();
  if (!lower) return false;
  return protectedPatterns(repoDefaultBranch).some((p) => matchGlob(lower, p.toLowerCase()));
}
