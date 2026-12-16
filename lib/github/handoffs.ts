import { env } from "@/lib/config/env";
import { type GH, pMap, repoDefaultBranch, requireRepo } from "@/lib/github/client";
import { normaliseAiName, sanitiseAiSlug } from "@/lib/mcp/identity";
import { toToolError } from "@/lib/mcp/errors";

const MAX_ASSISTANTS = 10;
const MAX_HANDOFF_LINES = 150;
const MAX_HANDOFF_BYTES = 12_000;

export type AssistantHandoffDigest = {
  ai_name: string;
  handoff_path?: string;
  updated?: string;
  branch?: string;
  sections: Record<string, string>;
  migrations: Array<{ path: string; bytes?: number }>;
  truncated?: boolean;
};

export type HandoffsResult = {
  ref: string;
  assistants: AssistantHandoffDigest[];
  warnings?: string[];
};

const KNOWN_SECTIONS = [
  "Objective",
  "Decisions",
  "Files changed",
  "Preview",
  "Next steps",
  "Open questions",
] as const;

export function parseHandoffMarkdown(raw: string): {
  updated?: string;
  branch?: string;
  sections: Record<string, string>;
  truncated: boolean;
} {
  const lines = raw.split(/\r?\n/);
  const truncated = lines.length > MAX_HANDOFF_LINES || Buffer.byteLength(raw, "utf8") > MAX_HANDOFF_BYTES;
  const capped = lines.slice(0, MAX_HANDOFF_LINES).join("\n").slice(0, MAX_HANDOFF_BYTES);
  const cappedLines = capped.split("\n");

  let updated: string | undefined;
  let branch: string | undefined;

  const metaLine = cappedLines.slice(0, 6).find((l) => /_updated\s+/i.test(l));
  if (metaLine) {
    const u = /_updated\s+([^·_\s]+)/i.exec(metaLine)?.[1];
    const b = /branch\s+`([^`]+)`/i.exec(metaLine)?.[1];
    if (u) updated = u;
    if (b) branch = b;
  }

  const sections: Record<string, string> = {};
  let currentKey: string | null = null;
  let buf: string[] = [];

  const flush = () => {
    if (!currentKey) return;
    const text = buf.join("\n").trim();
    if (text) sections[currentKey] = text;
    buf = [];
  };

  for (const line of cappedLines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      const rawTitle = heading[1]!;
      const matched = KNOWN_SECTIONS.find((s) => s.toLowerCase() === rawTitle.toLowerCase());
      currentKey = (matched ?? rawTitle).toLowerCase().replace(/\s+/g, "_");
      continue;
    }
    if (currentKey) buf.push(line);
  }
  flush();

  if (Object.keys(sections).length === 0 && capped.trim()) {
    sections.raw = capped.trim();
  }

  return { updated, branch, sections, truncated };
}

export async function readAiHandoffs(
  gh: GH,
  args: { repo?: string; ref?: string; ai_name?: string },
): Promise<HandoffsResult> {
  const target = requireRepo(args.repo);
  const { owner, repo } = target;
  const defaultBranch = await repoDefaultBranch(gh, target);
  const ref = args.ref?.trim() || defaultBranch || "main";
  const warnings: string[] = [];

  let treeSha: string;
  try {
    const { data } = await gh.rest.repos.getCommit({ owner, repo, ref });
    treeSha = data.commit.tree.sha;
  } catch (e) {
    throw toToolError(e, `read_ai_handoffs (resolving ref "${ref}")`);
  }

  let entries: Array<{ path: string; size?: number }> = [];
  try {
    const { data } = await gh.rest.git.getTree({
      owner,
      repo,
      tree_sha: treeSha,
      recursive: "1",
    });
    if (data.truncated) {
      warnings.push("Repository tree was truncated by GitHub; some ai/ entries may not appear.");
    }
    entries = (data.tree ?? [])
      .filter((t) => t.type === "blob" && typeof t.path === "string")
      .map((t) => ({ path: t.path as string, size: t.size }));
  } catch (e) {
    throw toToolError(e, "read_ai_handoffs (git.getTree)");
  }

  const root = (env.AI_WORKSPACE_DIR || "ai").replace(/^\/+|\/+$/g, "");
  const escapedRoot = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const handoffRe = new RegExp(`^${escapedRoot}/([^/]+)/handoff\\.md$`);
  const migrationRe = new RegExp(`^${escapedRoot}/([^/]+)/db/(.+\\.sql)$`);

  const filterSlug = args.ai_name?.trim()
    ? (normaliseAiName(args.ai_name) ?? sanitiseAiSlug(args.ai_name))
    : null;

  const byAi = new Map<string, { handoffPath?: string; migrations: Array<{ path: string; bytes?: number }> }>();

  for (const entry of entries) {
    const h = handoffRe.exec(entry.path);
    if (h) {
      const slug = h[1]!;
      if (filterSlug && slug !== filterSlug) continue;
      const cur = byAi.get(slug) ?? { migrations: [] };
      cur.handoffPath = entry.path;
      byAi.set(slug, cur);
      continue;
    }

    const m = migrationRe.exec(entry.path);
    if (m) {
      const slug = m[1]!;
      if (filterSlug && slug !== filterSlug) continue;
      const cur = byAi.get(slug) ?? { migrations: [] };
      cur.migrations.push({ path: entry.path, bytes: entry.size });
      byAi.set(slug, cur);
    }
  }

  const allNames = [...byAi.keys()].sort();
  if (allNames.length === 0) {
    return {
      ref,
      assistants: [],
      warnings: [
        filterSlug
          ? `No ${root}/${filterSlug}/handoff.md or migrations found on ref '${ref}'.`
          : `No ${root}/*/handoff.md files found on ref '${ref}'.`,
      ],
    };
  }

  const selectedNames = allNames.slice(0, MAX_ASSISTANTS);
  if (allNames.length > MAX_ASSISTANTS) {
    warnings.push(`Found ${allNames.length} assistant workspaces; returning the first ${MAX_ASSISTANTS}.`);
  }

  const settled = await pMap(selectedNames, async (aiName) => {
    const item = byAi.get(aiName)!;
    item.migrations.sort((a, b) => a.path.localeCompare(b.path));
    if (!item.handoffPath) {
      return {
        ai_name: aiName,
        sections: {},
        migrations: item.migrations,
      } satisfies AssistantHandoffDigest;
    }

    const res = await gh.rest.repos.getContent({ owner, repo, path: item.handoffPath, ref });
    const d = res.data as { content?: string; encoding?: string };
    const text = d.content && d.encoding === "base64"
      ? Buffer.from(d.content, "base64").toString("utf8")
      : "";
    const parsed = parseHandoffMarkdown(text);

    return {
      ai_name: aiName,
      handoff_path: item.handoffPath,
      updated: parsed.updated,
      branch: parsed.branch,
      sections: parsed.sections,
      migrations: item.migrations,
      truncated: parsed.truncated || undefined,
    } satisfies AssistantHandoffDigest;
  }, 6);

  const assistants: AssistantHandoffDigest[] = [];
  for (let i = 0; i < settled.length; i++) {
    const r = settled[i]!;
    if (r.status === "fulfilled") {
      assistants.push(r.value);
    } else {
      warnings.push(`Failed to read handoff for '${selectedNames[i]}': ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
    }
  }

  return {
    ref,
    assistants,
    warnings: warnings.length ? warnings : undefined,
  };
}
