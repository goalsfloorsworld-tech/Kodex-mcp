import { createHash } from "node:crypto";
import { secretPairs } from "@/lib/config/env";

/**
 * Token-shaped strings are redacted regardless of origin. Build logs, SQL errors
 * and GitHub error bodies all echo things their authors did not mean to echo.
 */
const TOKEN_SHAPED: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{36,}/g,
  /github_pat_[A-Za-z0-9_]{50,}/g,
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(?:postgres(?:ql)?|mongodb(?:\+srv)?|mysql|redis|rediss|amqp):\/\/[^\s:@/]+:[^\s@]+@/gi,
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  /\bkodex_(?:cs|dcs|oauth_v1|rt_v1|code_v1)[._][A-Za-z0-9._-]+/g,
];

/** Redact a single string: configured secret VALUES first, then token shapes. */
export function redactString(input: string): string {
  let out = input;
  for (const [name, value] of secretPairs()) {
    if (out.includes(value)) out = out.split(value).join(`[REDACTED:${name}]`);
  }
  for (const re of TOKEN_SHAPED) out = out.replace(re, "[REDACTED]");
  return out;
}

/**
 * Deep-redact any JSON-ish value. Applied inside ok()/fail() so no tool can
 * structurally return a response that skipped it.
 */
export function redactSecrets<T>(value: T, depth = 0): T {
  if (depth > 12) return value;
  if (typeof value === "string") return redactString(value) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((v) => redactSecrets(v, depth + 1)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src)) out[k] = redactSecrets(src[k], depth + 1);
    return out as unknown as T;
  }
  return value;
}

/** A stable, non-reversible fingerprint the dashboard can show instead of a secret. */
export function fingerprint(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 8);
}
