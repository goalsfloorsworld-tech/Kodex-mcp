import { ToolError } from "@/lib/mcp/errors";

/**
 * Patterns that are ACTUAL secret material. A hit refuses the whole commit.
 *
 * Deliberately NOT here: the bare word `service_role`. It matches legitimate,
 * correct code — `CREATE POLICY ... TO service_role`, a normal RLS grant;
 * `process.env.SUPABASE_SERVICE_ROLE_KEY`, the RIGHT way to reference it; and
 * comments warning about it. Blocking the word blocks the fix while the actual
 * key, a JWT, is already caught by the eyJ... rule below. A guard that fires on
 * the correct pattern trains people to disable it.
 */
export const SECRET_CONTENT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/AKIA[0-9A-Z]{16}/, "AWS access key id"],
  [/aws_secret_access_key\s*[=:]\s*\S{30,}/i, "AWS secret access key"],
  [/gh[pousr]_[A-Za-z0-9]{36,}/, "GitHub token"],
  [/github_pat_[A-Za-z0-9_]{50,}/, "GitHub fine-grained PAT"],
  [/sk-ant-[A-Za-z0-9_-]{20,}/, "Anthropic API key"],
  [/sk-(?:proj-)?[A-Za-z0-9_-]{32,}/, "OpenAI-style API key"],
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/, "private key"],
  [
    /eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/,
    "JWT (possibly a Supabase service_role key)",
  ],
  [/\bpostgres(?:ql)?:\/\/[^\s:@/]+:[^\s@]{3,}@/i, "Postgres connection string with password"],
  [/\bmongodb(?:\+srv)?:\/\/[^\s:@/]+:[^\s@]{3,}@/i, "MongoDB connection string with password"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/AIza[0-9A-Za-z_-]{35}/, "Google API key"],
];

export type SecretHit = { path: string; line: number; kind: string };

/** First hit per file; scanning every line of every file is not worth the time. */
export function findSecretsInContent(path: string, content: string): SecretHit | null {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    for (const [re, kind] of SECRET_CONTENT_PATTERNS) {
      if (re.test(line)) return { path, line: i + 1, kind };
    }
  }
  // Multi-line private-key blocks can span lines; re-check the whole blob once.
  if (/-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/.test(content)) {
    return { path, line: 1, kind: "private key" };
  }
  return null;
}

export function assertNoSecrets(files: Array<{ path: string; content?: string }>): void {
  for (const f of files) {
    if (!f.content) continue;
    const hit = findSecretsInContent(f.path, f.content);
    if (hit) {
      throw new ToolError(
        "BLOCKED_PATH",
        `Refusing to commit: ${hit.path} line ${hit.line} contains what looks like a ${hit.kind}.`,
        "Secrets belong in environment variables. Replace the literal with process.env.<NAME> and ask the user to set it in Vercel.",
      );
    }
  }
}
