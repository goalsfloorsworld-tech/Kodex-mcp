import { describe, expect, it } from "vitest";
import {
  classify, collapse, extractStructured, normaliseEvents, scoreLine,
  selectErrorLines, stripAnsi,
} from "@/lib/vercel/logs";
import { redactSecrets } from "@/lib/guards/redact";
import { slugifyBranch } from "@/lib/vercel/deployments";
import * as F from "./fixtures/vercel-events";

describe("event normalisation", () => {
  it("handles the nested payload shape", () => {
    const lines = normaliseEvents(F.NEXT_TS_FAILURE);
    expect(lines.length).toBeGreaterThan(5);
    expect(lines.some((l) => l.text.includes("Failed to compile."))).toBe(true);
  });

  it("handles the flat shape the API also emits", () => {
    const lines = normaliseEvents(F.FLAT_SHAPE);
    expect(lines).toHaveLength(2);
    expect(lines[0]!.text).toContain("Module not found");
  });

  it("handles an { events: [...] } wrapper and junk input", () => {
    expect(normaliseEvents({ events: F.FLAT_SHAPE }).length).toBe(2);
    expect(normaliseEvents(null)).toEqual([]);
    expect(normaliseEvents("nonsense")).toEqual([]);
    expect(normaliseEvents([{ type: "stdout" }])).toEqual([]);
  });

  it("strips ANSI colour codes, which Next's output is full of", () => {
    expect(stripAnsi("\u001b[36m▲ Next.js\u001b[0m")).toBe("▲ Next.js");
    const lines = normaliseEvents(F.NEXT_TS_FAILURE);
    expect(lines.some((l) => l.text.includes("\u001b["))).toBe(false);
  });

  it("splits multi-line event text into separate lines", () => {
    const lines = normaliseEvents([
      { type: "stderr", payload: { date: 1, deploymentId: "d", id: "1", serial: "1", text: "a\nb\nc" } },
    ]);
    expect(lines).toHaveLength(3);
  });
});

describe("error line scoring and selection", () => {
  it("ranks real errors above noise", () => {
    expect(scoreLine({ ts: 0, type: "stderr", text: "Failed to compile." })).toBe(100);
    expect(scoreLine({ ts: 0, type: "stderr", text: "Type error: nope" })).toBe(95);
    expect(scoreLine({ ts: 0, type: "stdout", text: "   Creating an optimized build ..." })).toBe(0);
  });

  it("returns a small, useful excerpt from a 10-line failure", () => {
    const lines = normaliseEvents(F.NEXT_TS_FAILURE);
    const excerpt = selectErrorLines(lines, 60);
    expect(excerpt.join("\n")).toContain("Failed to compile.");
    expect(excerpt.join("\n")).toContain("./app/api/billing/route.ts:23:11");
    expect(excerpt.length).toBeLessThan(lines.length + 1);
  });

  it("collapses repeated identical lines", () => {
    const out = collapse(["same", "same", "same", "other"]);
    expect(out[0]).toContain("(×3)");
    expect(out).toHaveLength(2);
  });

  it("deduplicates webpack's habit of printing the same error several times", () => {
    const excerpt = selectErrorLines(normaliseEvents(F.REPEATED_BLOCK), 60);
    const dupes = excerpt.filter((l) => l.includes("Duplicate identifier"));
    expect(dupes.length).toBeLessThanOrEqual(2);
  });

  it("truncates very long lines", () => {
    const long = "x".repeat(2000);
    const out = selectErrorLines(
      [{ ts: 0, type: "stderr", text: `Type error: ${long}` }],
      60,
    );
    expect(out[0]!.length).toBeLessThanOrEqual(400);
  });
});

describe("structured error extraction", () => {
  it("parses the Next.js file:line:column block", () => {
    const errors = extractStructured(normaliseEvents(F.NEXT_TS_FAILURE));
    expect(errors.length).toBeGreaterThan(0);
    const primary = errors[0]!;
    expect(primary.file).toBe("app/api/billing/route.ts");
    expect(primary.line).toBe(23);
    expect(primary.column).toBe(11);
    expect(primary.message).toContain("not assignable to parameter of type 'number'");
  });

  it("parses the tsc file(line,col): error TSxxxx form", () => {
    const errors = extractStructured(normaliseEvents(F.TSC_STYLE));
    expect(errors[0]).toMatchObject({
      file: "lib/stripe.ts", line: 12, column: 5, code: "TS2554",
    });
  });

  it("extracts an unresolved module", () => {
    const errors = extractStructured(normaliseEvents(F.FLAT_SHAPE));
    expect(errors.some((e) => e.message.includes("stripe"))).toBe(true);
  });

  it("de-duplicates identical errors", () => {
    const errors = extractStructured(normaliseEvents(F.REPEATED_BLOCK));
    expect(errors).toHaveLength(1);
  });

  it("returns nothing for a clean build", () => {
    expect(extractStructured(normaliseEvents(F.CLEAN_BUILD))).toHaveLength(0);
  });
});

describe("failure classification — what the model must NOT retry", () => {
  const of = (fixture: unknown) => classify(normaliseEvents(fixture));

  it("a type error is retryable", () => {
    const c = of(F.NEXT_TS_FAILURE);
    expect(c.classification).toBe("code_error");
    expect(c.retryable).toBe(true);
  });

  it("a missing env var is NOT retryable", () => {
    const c = of(F.MISSING_ENV_VAR);
    expect(c.classification).toBe("missing_env_var");
    expect(c.retryable).toBe(false);
    expect(c.advice).toContain("Only the user can add it");
  });

  it("out of memory is NOT retryable", () => {
    const c = of(F.OOM);
    expect(c.classification).toBe("resource");
    expect(c.retryable).toBe(false);
  });

  it("a missing dependency is retryable, with a lockfile caveat", () => {
    const c = of(F.FLAT_SHAPE);
    expect(c.classification).toBe("missing_dependency");
    expect(c.retryable).toBe(true);
    expect(c.advice).toContain("lockfile");
  });

  it("a network flake is retryable but must not rewrite code", () => {
    const c = of(F.FLAKE);
    expect(c.classification).toBe("flake");
    expect(c.advice).toContain("do not rewrite code");
  });
});

describe("secret redaction in build logs", () => {
  it("scrubs configured secret VALUES that a build echoed", () => {
    process.env.GITHUB_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const payload = { log_excerpt: normaliseEvents(F.LEAKY_LOG).map((l) => l.text) };
    const out = JSON.stringify(redactSecrets(payload));
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(out).toContain("[REDACTED");
    delete process.env.GITHUB_TOKEN;
  });

  it("scrubs token-shaped strings nobody configured", () => {
    const payload = { log_excerpt: normaliseEvents(F.LEAKY_LOG).map((l) => l.text) };
    const out = JSON.stringify(redactSecrets(payload));
    expect(out).not.toContain("supersecretpw");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0");
  });

  it("leaves the actionable part of the log intact", () => {
    const payload = { log_excerpt: normaliseEvents(F.LEAKY_LOG).map((l) => l.text) };
    const out = JSON.stringify(redactSecrets(payload));
    expect(out).toContain("Failed to compile.");
  });
});

describe("branch slugification for preview aliases", () => {
  it("turns a namespaced branch into a hostname-safe slug", () => {
    expect(slugifyBranch("claude/add-billing")).toBe("claude-add-billing");
    expect(slugifyBranch("gemini/fix_auth")).toBe("gemini-fix-auth");
    expect(slugifyBranch("Feature/ABC-123")).toBe("feature-abc-123");
  });

  it("truncates very long branch names", () => {
    expect(slugifyBranch(`claude/${"x".repeat(200)}`).length).toBeLessThanOrEqual(63);
  });
});
