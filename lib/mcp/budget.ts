import { LIMITS } from "@/lib/config/constants";

/** ~4 chars per token. Good enough for a budget assertion, not for billing. */
export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 4);
}

/** Drop keys whose value carries no information, to save tokens. */
export function elideEmpty<T>(value: T, depth = 0): T {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => elideEmpty(v, depth + 1)) as unknown as T;

  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(src)) {
    const v = elideEmpty(src[k], depth + 1);
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0) continue;
    out[k] = v;
  }
  return out as unknown as T;
}

/**
 * Keep a response under the byte cap by DEGRADING, never by erroring.
 * Arrays shrink from the end; the shape stays valid so the model can still act.
 */
export function enforceResponseBudget<T>(payload: T): T {
  let json = safeStringify(payload);
  if (json.length <= LIMITS.RESPONSE_MAX_BYTES) return payload;

  const obj = payload as unknown as Record<string, unknown>;
  if (!obj || typeof obj !== "object") return payload;

  const arrayKeys = Object.keys(obj)
    .filter((k) => Array.isArray(obj[k]))
    .sort((a, b) => safeStringify(obj[b]).length - safeStringify(obj[a]).length);

  const notes: string[] = [];
  for (const key of arrayKeys) {
    const arr = obj[key] as unknown[];
    while (arr.length > 1 && json.length > LIMITS.RESPONSE_MAX_BYTES) {
      arr.pop();
      json = safeStringify(payload);
    }
    if (json.length <= LIMITS.RESPONSE_MAX_BYTES) {
      notes.push(`'${key}' was truncated to fit the ${LIMITS.RESPONSE_MAX_BYTES}-byte response budget.`);
      break;
    }
  }

  if (notes.length) {
    const existing = Array.isArray(obj.warnings) ? (obj.warnings as string[]) : [];
    obj.warnings = [...existing, ...notes];
  }
  return payload;
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * Middle-truncate a file: head 60%, tail 40%. Imports live at the top and
 * exports at the bottom, so head-only truncation loses the half that matters.
 */
export function middleTruncate(
  content: string,
  maxBytes: number,
  maxLines: number,
): { text: string; truncated: boolean; omittedLines: number } {
  const lines = content.split("\n");
  const withinLines = lines.length <= maxLines;
  const withinBytes = Buffer.byteLength(content, "utf8") <= maxBytes;
  if (withinLines && withinBytes) {
    return { text: content, truncated: false, omittedLines: 0 };
  }

  const budgetLines = Math.min(maxLines, Math.max(20, Math.floor(maxBytes / 60)));
  const headCount = Math.max(1, Math.floor(budgetLines * 0.6));
  const tailCount = Math.max(1, budgetLines - headCount);
  if (headCount + tailCount >= lines.length) {
    return { text: content.slice(0, maxBytes), truncated: true, omittedLines: 0 };
  }

  const head = lines.slice(0, headCount);
  const tail = lines.slice(lines.length - tailCount);
  const omitted = lines.length - headCount - tailCount;
  const marker = `… [${omitted} lines omitted — use line_range to read this region] …`;
  return { text: [...head, marker, ...tail].join("\n"), truncated: true, omittedLines: omitted };
}

/** Prefix lines with `N→` so the model can cite exact locations cheaply. */
export function numberLines(content: string, startLine = 1): string {
  return content
    .split("\n")
    .map((l, i) => `${startLine + i}\u2192${l}`)
    .join("\n");
}
