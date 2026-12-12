import { env } from "@/lib/config/env";

/**
 * AI identity.
 *
 * Several assistants work on the same repository. Each one gets its own branch
 * namespace (`claude/add-billing`) and its own workspace (`ai/claude/`), so they
 * never collide and a human can see at a glance who did what.
 */

/** The per-request `_meta` envelope key carrying clientInfo in MCP 2026-07-28. */
export const CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";

const ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude/i, "claude"],
  [/claude/i, "claude"],
  [/^gemini|google.?gemini/i, "gemini"],
  [/^cursor/i, "cursor"],
  [/^(visual.?studio.?code|vs.?code)/i, "vscode"],
  [/^windsurf|codeium/i, "windsurf"],
  [/^zed/i, "zed"],
  [/^cline/i, "cline"],
  [/^roo/i, "roo"],
  [/^continue/i, "continue"],
  [/^copilot|github.?copilot/i, "copilot"],
  [/^openai|chatgpt/i, "openai"],
  [/inspector/i, "inspector"],
  [/^mcp.?remote/i, "mcp-remote"],
];

/**
 * Normalise a raw client name into a clean, filesystem- and ref-safe slug.
 * Returns null when nothing usable is left, so callers can fall through.
 */
export function normaliseAiName(rawInput: string | undefined | null): string | null {
  if (!rawInput) return null;
  let s = String(rawInput).trim();
  if (!s) return null;

  for (const [re, slug] of ALIASES) {
    if (re.test(s)) return slug;
  }

  s = s.toLowerCase();
  s = s.replace(/^@[^/]+\//, "");                       // @scope/pkg -> pkg
  s = s.replace(/\b(mcp|client|cli|desktop|code|app|extension|server|plugin)\b/g, " ");
  s = s.replace(/[^a-z0-9]+/g, "-");
  s = s.replace(/-+/g, "-").replace(/^-|-$/g, "");
  s = s.slice(0, 24).replace(/-$/, "");

  return s.length >= 2 ? s : null;
}

/**
 * Sanitise a slug that is about to become a path segment or a ref prefix.
 * `../../main` collapses to `main`, which the branch deny-list then refuses —
 * the sanitiser removes the traversal, the deny-list removes the target.
 */
export function sanitiseAiSlug(name: string | undefined | null): string {
  const s = (name ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-")
    .replace(/^-|-$/g, "").slice(0, 24).replace(/-$/, "");
  return s.length >= 2 ? s : "ai";
}

type UnknownCtx = {
  mcpReq?: { envelope?: Record<string, unknown>; _meta?: Record<string, unknown> };
  http?: { req?: Request };
};

function fromEnvelope(ctx: UnknownCtx | undefined): string | null {
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const meta = ctx?.mcpReq?._meta as Record<string, unknown> | undefined;
  for (const src of [envelope, meta]) {
    const info = src?.[CLIENT_INFO_KEY] as { name?: string; title?: string } | undefined;
    if (info && typeof info === "object") {
      const n = normaliseAiName(info.title) ?? normaliseAiName(info.name);
      if (n) return n;
    }
  }
  return null;
}

function fromUserAgent(ctx: UnknownCtx | undefined): string | null {
  const ua = ctx?.http?.req?.headers?.get("user-agent");
  if (!ua) return null;
  // Only trust a UA when it matches a known client; generic agents mean nothing.
  for (const [re, slug] of ALIASES) if (re.test(ua)) return slug;
  return null;
}

/** Set from the MCP `initialize` handshake when a client performs one. */
let handshakeName: string | null = null;

export function rememberHandshakeClient(name: string | undefined): void {
  const n = normaliseAiName(name);
  if (n) handshakeName = n;
}

export function __resetIdentityForTests(): void {
  handshakeName = null;
}

export type AiIdentity = {
  name: string;
  source: "argument" | "env" | "clientInfo" | "handshake" | "user-agent" | "default";
  workspace: string;
  handoff: string;
  dbDir: string;
  branchPrefix: string;
};

/**
 * Resolve the acting AI, in precedence order:
 *   1. explicit `ai_name` tool argument
 *   2. AI_NAME_OVERRIDE
 *   3. clientInfo from the per-request _meta envelope (MCP 2026-07-28)
 *   4. clientInfo captured at the initialize handshake (legacy era)
 *   5. a recognised User-Agent
 *   6. "ai"
 */
export function resolveIdentity(argName?: string, ctx?: unknown): AiIdentity {
  const c = ctx as UnknownCtx | undefined;

  let name: string | null = null;
  let source: AiIdentity["source"] = "default";

  const fromArg = normaliseAiName(argName);
  if (fromArg) { name = fromArg; source = "argument"; }

  if (!name) {
    const o = normaliseAiName(env.AI_NAME_OVERRIDE);
    if (o) { name = o; source = "env"; }
  }
  if (!name) {
    const e = fromEnvelope(c);
    if (e) { name = e; source = "clientInfo"; }
  }
  if (!name && handshakeName) { name = handshakeName; source = "handshake"; }
  if (!name) {
    const u = fromUserAgent(c);
    if (u) { name = u; source = "user-agent"; }
  }

  const slug = sanitiseAiSlug(name);
  const root = env.AI_WORKSPACE_DIR;

  return {
    name: slug,
    source,
    workspace: `${root}/${slug}/`,
    handoff: `${root}/${slug}/handoff.md`,
    dbDir: `${root}/${slug}/db/`,
    // BRANCH_PREFIX, when set, forces one fixed prefix for every assistant.
    branchPrefix: env.BRANCH_PREFIX ?? `${slug}/`,
  };
}

/**
 * Apply the branch prefix. A caller-supplied name that already contains a '/'
 * is respected verbatim — the model may have a good reason for it, and
 * assertBranchAllowed still runs on the final result either way.
 *
 * A BARE protected name is NOT silently rescued by prefixing: a model asking
 * for "main" means `main`, and turning that into `claude/main` would answer a
 * question it did not ask. The caller checks `isBareProtectedName` first and
 * refuses, so the model gets an explicit PROTECTED_BRANCH instead of a branch
 * it did not intend.
 */
export function applyBranchPrefix(branch: string, identity: AiIdentity): string {
  const b = branch.trim().replace(/^refs\/heads\//, "").replace(/^\/+/, "");
  if (b.includes("/")) return b;
  const prefix = identity.branchPrefix.endsWith("/")
    ? identity.branchPrefix
    : `${identity.branchPrefix}/`;
  return `${prefix}${b}`;
}

/** The template suggested when an assistant has no handoff.md yet. */
export function handoffTemplate(identity: AiIdentity, branch?: string): string {
  return [
    `# Handoff — ${identity.name}`,
    `_updated ${new Date().toISOString()}${branch ? ` · branch \`${branch}\`` : ""}_`,
    "",
    "## Objective",
    "<what you are trying to achieve, in two sentences>",
    "",
    "## Decisions",
    "- <architectural choice and why>",
    "",
    "## Files changed",
    "- `path/to/file.ts` — <what and why>",
    "",
    "## Preview",
    "<preview URL, or 'not deployed yet'>",
    "",
    "## Next steps",
    "1. <the next concrete action>",
    "",
    "## Open questions",
    "- <anything a human must decide>",
    "",
  ].join("\n");
}

/**
 * True when a BARE (unprefixed) branch name is itself a protected name.
 * Checked before prefixing so `create_branch({branch:"main"})` is refused with
 * PROTECTED_BRANCH rather than quietly becoming `claude/main`.
 */
export function isBareProtectedName(branch: string, isProtected: (b: string) => boolean): boolean {
  const b = branch.trim().replace(/^refs\/heads\//, "").replace(/^\/+/, "");
  return !b.includes("/") && isProtected(b);
}
