/** Codes the model can branch on. Every one carries an actionable `fix`. */
export type ToolErrorCode =
  | "NOT_CONFIGURED"
  | "PROTECTED_BRANCH"
  | "BLOCKED_PATH"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "VALIDATION"
  | "SQL_ERROR"
  | "BUDGET_EXCEEDED"
  | "TIMEOUT";

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly fix: string | undefined;

  constructor(code: ToolErrorCode, message: string, fix?: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.fix = fix;
  }
}

export function isToolError(e: unknown): e is ToolError {
  return e instanceof ToolError;
}

/** HTTP status from an unknown thrown value (Octokit errors carry `.status`). */
export function httpStatus(e: unknown): number | undefined {
  if (e && typeof e === "object" && "status" in e) {
    const s = (e as { status: unknown }).status;
    if (typeof s === "number") return s;
  }
  return undefined;
}

/** Map an unknown throw into a ToolError without losing the useful part. */
export function toToolError(e: unknown, context: string): ToolError {
  if (isToolError(e)) return e;

  const status = httpStatus(e);
  const msg = e instanceof Error ? e.message : String(e);

  if (status === 401) {
    return new ToolError("NOT_CONFIGURED", `${context}: upstream rejected the token (401).`,
      "Check GITHUB_TOKEN / KODEX_VERCEL_TOKEN in this server's environment variables, then redeploy.");
  }
  if (status === 403) {
    if (/rate limit|secondary/i.test(msg)) {
      return new ToolError("RATE_LIMITED", `${context}: rate limited.`, "Wait ~60s and retry.");
    }
    return new ToolError("NOT_CONFIGURED", `${context}: forbidden (403). ${msg}`,
      "The token lacks the required permission for this resource.");
  }
  if (status === 404) {
    return new ToolError("NOT_FOUND", `${context}: not found (404). ${msg}`,
      "Verify the path/branch/id exists. Call scan_repo_structure to list real paths.");
  }
  if (status === 409 || status === 422) {
    return new ToolError("CONFLICT", `${context}: ${msg}`,
      "The target moved or already exists. Re-read the current state and retry.");
  }
  if (status === 429) {
    return new ToolError("RATE_LIMITED", `${context}: too many requests.`, "Retry after ~60s.");
  }
  if (e instanceof Error && e.name === "AbortError") {
    return new ToolError("TIMEOUT", `${context}: timed out.`,
      "Call again with the same arguments; the work may have completed upstream.");
  }
  return new ToolError("UPSTREAM_ERROR", `${context}: ${msg}`, "Transient; retry once.");
}
