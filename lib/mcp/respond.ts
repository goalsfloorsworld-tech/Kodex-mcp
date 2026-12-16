import { redactSecrets } from "@/lib/guards/redact";
import { elideEmpty, enforceResponseBudget, safeStringify } from "@/lib/mcp/budget";
import { type ToolErrorCode, isToolError } from "@/lib/mcp/errors";

export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/**
 * The ONE exit every tool returns through.
 *
 * Redaction and budgeting live here, not in individual tools, so the guarantees
 * in plan/06 are structural rather than a convention somebody can forget.
 */
export function ok(
  payload: Record<string, unknown>,
  opts: { preserveTestFixtureContent?: boolean } = {},
): ToolResult {
  const withOk = { ok: true, ...payload };
  const redacted = redactSecrets(withOk, 0, opts);
  const shaped = enforceResponseBudget(elideEmpty(redacted));
  return {
    content: [{ type: "text", text: safeStringify(shaped) }],
    structuredContent: shaped as Record<string, unknown>,
  };
}

export function fail(code: ToolErrorCode, message: string, fix?: string): ToolResult {
  const body = redactSecrets({ ok: false, error: code, message, fix });
  return { isError: true, content: [{ type: "text", text: safeStringify(body) }] };
}

/**
 * Convert any throw into an actionable, returned error.
 * A thrown error becomes an opaque JSON-RPC internal error the model cannot act on.
 */
export function failFrom(e: unknown, context: string): ToolResult {
  if (isToolError(e)) return fail(e.code, e.message, e.fix);
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && e.name === "AbortError") {
    return fail("TIMEOUT", `${context}: timed out.`,
      "Call again with the same arguments; the upstream work may have completed.");
  }
  return fail("UPSTREAM_ERROR", `${context}: ${msg}`, "Transient; retry once.");
}
