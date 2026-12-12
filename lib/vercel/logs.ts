import { LIMITS } from "@/lib/config/constants";
import { vercelFetch } from "@/lib/vercel/client";

export type RawEvent = Record<string, unknown>;
export type LogLine = { ts: number; type: string; text: string; level?: string };

export type StructuredError = {
  file?: string;
  line?: number;
  column?: number;
  code?: string;
  message: string;
};

export type Classification =
  | "code_error"
  | "missing_dependency"
  | "missing_env_var"
  | "build_config"
  | "resource"
  | "quota"
  | "flake"
  | "unknown";

const ANSI = /[\u001B\u009B][[\]()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[0-9A-PR-TZcf-nq-uy=><]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

/** Vercel's events endpoint returns two shapes in the wild. Normalise both. */
export function normaliseEvents(raw: unknown): LogLine[] {
  const rows: RawEvent[] = Array.isArray(raw)
    ? (raw as RawEvent[])
    : raw && typeof raw === "object" && Array.isArray((raw as { events?: unknown }).events)
      ? ((raw as { events: RawEvent[] }).events)
      : [];

  const out: LogLine[] = [];
  for (const r of rows) {
    const payload = (r.payload ?? {}) as Record<string, unknown>;
    const text = (payload.text ?? r.text) as string | undefined;
    if (typeof text !== "string") continue;
    const ts = Number(payload.date ?? payload.created ?? r.date ?? r.created ?? 0);
    const type = String(r.type ?? "stdout");
    const level = (r.level ?? payload.level) as string | undefined;
    for (const line of stripAnsi(text).split("\n")) {
      out.push({ ts, type, text: line.replace(/\s+$/, ""), level });
    }
  }
  return out;
}

type Sig = { re: RegExp; score: number };

const SIGNATURES: readonly Sig[] = [
  { re: /^\s*Failed to compile/i, score: 100 },
  { re: /^\s*\.\/.+:\d+:\d+\s*$/, score: 95 },
  { re: /^\s*Type error:/i, score: 95 },
  { re: /\berror TS\d{4,5}\b/, score: 95 },
  { re: /\bTS\d{4,5}\b/, score: 80 },
  { re: /Module not found/i, score: 90 },
  { re: /Cannot find (module|name|package)/i, score: 90 },
  { re: /^\s*(SyntaxError|ReferenceError|TypeError|RangeError|EvalError):/, score: 85 },
  { re: /Error: Command "[^"]+" exited with \d+/, score: 80 },
  { re: /\[vite\]:|Rollup failed to resolve/i, score: 85 },
  { re: /^\s*\d+:\d+\s+error\s+/, score: 75 },
  { re: /npm ERR!|ERR_PNPM_|yarn error|pnpm ERR/, score: 75 },
  { re: /ELIFECYCLE|ENOENT|EACCES|EADDRINUSE/, score: 70 },
  { re: /JavaScript heap out of memory|FATAL ERROR:/i, score: 95 },
  { re: /^\s*Error:/, score: 70 },
  { re: /^\s{2,}at .+\(.+:\d+:\d+\)\s*$/, score: 40 },
];

export function scoreLine(l: LogLine): number {
  let best = 0;
  for (const s of SIGNATURES) if (s.re.test(l.text)) best = Math.max(best, s.score);
  if (best === 0 && (l.type === "stderr" || l.type === "fatal")) best = 30;
  if (l.type === "exit") best = Math.max(best, 60);
  return best;
}

export function classify(lines: readonly LogLine[]): { classification: Classification; retryable: boolean; advice: string } {
  const blob = lines.map((l) => l.text).join("\n");

  if (/JavaScript heap out of memory|FATAL ERROR: .*allocation failed|out-of-memory/i.test(blob)) {
    return { classification: "resource", retryable: false,
      advice: "The build ran out of memory. This is a plan/configuration issue, not a code typo. Tell the user." };
  }
  if (/(Environment variable|env var)[^\n]*(is not defined|missing|required)|supabaseUrl is required|Invalid API key|Missing .*_KEY/i.test(blob)) {
    return { classification: "missing_env_var", retryable: false,
      advice: "A required environment variable is missing. Only the user can add it in Vercel -> Project Settings -> Environment Variables. Do not retry." };
  }
  if (/concurrency limit|spending limit|exceeded your|BLOCKED/i.test(blob)) {
    return { classification: "quota", retryable: false,
      advice: "An account-level limit stopped this build. The user must resolve it in their Vercel account." };
  }
  if (/Command "[^"]*" not found|No Output Directory|Couldn't find any `pages` or `app`/i.test(blob)) {
    return { classification: "build_config", retryable: false,
      advice: "The build command or output directory is misconfigured in Project Settings, not in code." };
  }
  if (/Module not found: Can't resolve '([^'.][^']*)'/i.test(blob)) {
    return { classification: "missing_dependency", retryable: true,
      advice: "A package is imported but not declared. Add it to package.json — note the lockfile is NOT updated by Kodex, so the user may need to run an install locally." };
  }
  if (/ECONNRESET|ETIMEDOUT|socket hang up|registry\.npmjs\.org.*(5\d\d)|network timeout/i.test(blob)) {
    return { classification: "flake", retryable: true,
      advice: "This looks like a transient network failure. Re-commit (or ask the user to redeploy) once; do not rewrite code." };
  }
  if (/Type error:|error TS\d|Failed to compile|SyntaxError|Rollup failed to resolve/i.test(blob)) {
    return { classification: "code_error", retryable: true,
      advice: "A real compile error. Read the file at the reported line, fix it, and re-commit." };
  }
  return { classification: "unknown", retryable: true,
    advice: "Could not classify the failure. Read the excerpt and judge for yourself." };
}

/**
 * Parse Next.js / tsc error blocks into structure. With file+line+message the
 * model can jump straight to read_files_batch and never read the log at all.
 */
export function extractStructured(lines: readonly LogLine[]): StructuredError[] {
  const out: StructuredError[] = [];
  const texts = lines.map((l) => l.text);

  for (let i = 0; i < texts.length; i++) {
    const t = texts[i]!;

    // Next.js block:  ./path/file.ts:23:11  \n  Type error: ...
    const loc = /^\s*\.?\/?(\S+?):(\d+):(\d+)\s*$/.exec(t);
    if (loc) {
      const next = texts.slice(i + 1, i + 4).find((x) => /^\s*(Type error|Error|SyntaxError):/i.test(x));
      if (next) {
        out.push({
          file: loc[1]!.replace(/^\.\//, ""),
          line: Number(loc[2]),
          column: Number(loc[3]),
          message: next.replace(/^\s*(Type error|Error|SyntaxError):\s*/i, "").trim(),
        });
        continue;
      }
    }

    // tsc style:  path/file.ts(23,11): error TS2345: message
    const tsc = /^(\S+?)\((\d+),(\d+)\):\s*error\s+(TS\d{4,5}):\s*(.+)$/.exec(t);
    if (tsc) {
      out.push({
        file: tsc[1], line: Number(tsc[2]), column: Number(tsc[3]),
        code: tsc[4], message: tsc[5]!.trim(),
      });
      continue;
    }

    // eslint style: path  \n  12:3  error  message  rule
    const esl = /^\s*(\d+):(\d+)\s+error\s+(.+?)(?:\s{2,}\S+)?$/.exec(t);
    if (esl) {
      const file = [...texts.slice(0, i)].reverse().find((x) => /^\.?\/?\S+\.\w+$/.test(x.trim()));
      out.push({
        file: file?.trim().replace(/^\.\//, ""),
        line: Number(esl[1]), column: Number(esl[2]), message: esl[3]!.trim(),
      });
      continue;
    }

    const mod = /Module not found: Can't resolve '(.+?)'/.exec(t);
    if (mod) {
      out.push({ message: `Module not found: cannot resolve '${mod[1]}'` });
      continue;
    }

    // A compiler error with no location line of its own is still an error worth
    // surfacing. Excluded: the build's exit cause, which carries no diagnostic.
    const bare = /^\s*(?:Type error|SyntaxError|ReferenceError|TypeError|Error):\s*(.+)$/.exec(t);
    if (bare?.[1] && !/^Command ".+" exited with/.test(bare[1])) {
      const already = out.some((e) => e.message === bare[1]!.trim());
      if (!already) out.push({ message: bare[1].trim() });
    }
  }

  // Attach TS codes that appear on an adjacent line to the structured entry.
  for (const e of out) {
    if (e.code) continue;
    const idx = texts.findIndex((x) => e.message && x.includes(e.message.slice(0, 40)));
    if (idx >= 0) {
      const near = texts.slice(Math.max(0, idx - 2), idx + 3).join(" ");
      const code = /\b(TS\d{4,5})\b/.exec(near);
      if (code) e.code = code[1];
    }
  }

  // De-duplicate on file+line+message.
  const seen = new Set<string>();
  return out.filter((e) => {
    const k = `${e.file ?? ""}:${e.line ?? ""}:${e.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function selectErrorLines(lines: readonly LogLine[], maxLines: number): string[] {
  const scores = lines.map(scoreLine);
  const keep = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    if ((scores[i] ?? 0) >= 50) {
      for (let j = Math.max(0, i - 3); j <= Math.min(lines.length - 1, i + 6); j++) keep.add(j);
    }
  }
  if (keep.size === 0) {
    for (let i = 0; i < lines.length; i++) if ((scores[i] ?? 0) >= 30) keep.add(i);
  }

  const picked = [...keep].sort((a, b) => a - b).map((i) => lines[i]!.text);
  return collapse(picked).slice(-maxLines).map((l) => l.slice(0, LIMITS.LOG_LINE_MAX_CHARS));
}

/** Collapse consecutive duplicates and repeated blocks (webpack prints 3x). */
export function collapse(lines: readonly string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i]!;
    let n = 1;
    while (i + n < lines.length && lines[i + n] === cur) n++;
    out.push(n > 1 ? `${cur}   … (×${n})` : cur);
    i += n;
  }
  // Drop exact repeats of a line already emitted more than twice overall.
  const counts = new Map<string, number>();
  return out.filter((l) => {
    if (!l.trim()) return true;
    const c = (counts.get(l) ?? 0) + 1;
    counts.set(l, c);
    return c <= 2;
  });
}

export async function getBuildLogs(args: {
  deployment_id: string;
  mode?: "errors" | "tail" | "full";
  max_lines?: number;
  deadline?: number;
}): Promise<Record<string, unknown>> {
  const mode = args.mode ?? "errors";
  const maxLines = Math.min(args.max_lines ?? LIMITS.LOG_MAX_LINES, 300);
  const deadline = args.deadline ?? Date.now() + 25_000;

  const raw = await vercelFetch<unknown>(
    `/v3/deployments/${encodeURIComponent(args.deployment_id)}/events`,
    { query: { builds: 1, limit: -1, direction: "backward" }, deadline },
  );

  const all = normaliseEvents(raw).reverse(); // back to chronological
  const total = all.length;

  if (mode === "full") {
    return {
      deployment_id: args.deployment_id,
      mode,
      lines_total: total,
      lines_returned: Math.min(total, maxLines),
      log_excerpt: all.slice(-maxLines).map((l) => l.text.slice(0, LIMITS.LOG_LINE_MAX_CHARS)),
    };
  }

  if (mode === "tail") {
    return {
      deployment_id: args.deployment_id,
      mode,
      lines_total: total,
      lines_returned: Math.min(total, maxLines),
      log_excerpt: all.slice(-maxLines).map((l) => l.text.slice(0, LIMITS.LOG_LINE_MAX_CHARS)),
    };
  }

  const excerpt = selectErrorLines(all, maxLines);
  const errors = extractStructured(all).slice(0, 10);
  const { classification, retryable, advice } = classify(all);

  const files = new Set(errors.map((e) => e.file).filter(Boolean));
  const summary = errors.length
    ? `${errors.length} error${errors.length === 1 ? "" : "s"}${files.size ? ` in ${files.size} file${files.size === 1 ? "" : "s"}` : ""}.`
    : "Build failed; no structured compiler error was found. Read the excerpt.";

  return {
    deployment_id: args.deployment_id,
    mode,
    classification,
    retryable,
    advice,
    summary,
    primary_error: errors[0],
    errors,
    log_excerpt: excerpt,
    lines_total: total,
    lines_returned: excerpt.length,
    next_step: retryable && errors[0]?.file
      ? `Call read_files_batch on ${errors[0].file} (line_range around line ${errors[0].line ?? 1}), fix the error, then commit_multiple_files to the same branch.`
      : "Report this to the user; it is not fixable by editing code.",
  };
}
