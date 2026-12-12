import { cookies, headers } from "next/headers";
import { CheckRow } from "@/components/CheckRow";
import { ConfigTabs, type Snippet } from "@/components/ConfigTabs";
import { CopyButton } from "@/components/CopyButton";
import { UnlockForm } from "@/components/UnlockForm";
import { Badge, Card, Code } from "@/components/ui/primitives";
import { type Check, runAllChecks } from "@/lib/checks";
import { UI_COOKIE, isUnlocked } from "@/lib/checks/unlock";
import { env } from "@/lib/config/env";
import { ALL_TOOLS } from "@/lib/mcp/register";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SECRET_PLACEHOLDER = "<YOUR_MCP_AUTH_SECRET>";

async function originUrl(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

function snippets(endpoint: string, secret: string): Snippet[] {
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      language: "bash",
      body: `claude mcp add --transport http kodex \\\n  ${endpoint} \\\n  --header "Authorization: Bearer ${secret}"`,
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      language: "json",
      body: JSON.stringify(
        {
          mcpServers: {
            kodex: {
              command: "npx",
              args: ["-y", "mcp-remote", endpoint, "--header", `Authorization: Bearer ${secret}`],
            },
          },
        },
        null,
        2,
      ),
      note:
        "Add to claude_desktop_config.json (macOS: ~/Library/Application Support/Claude/, Windows: %APPDATA%\\Claude\\). If your build offers a custom connector with a header field, use the endpoint directly instead of the mcp-remote bridge.",
    },
    {
      id: "cursor",
      label: "Cursor",
      language: "json",
      body: JSON.stringify(
        { mcpServers: { kodex: { url: endpoint, headers: { Authorization: `Bearer ${secret}` } } } },
        null,
        2,
      ),
      note: "Save as .cursor/mcp.json in the project, or ~/.cursor/mcp.json globally.",
    },
    {
      id: "gemini",
      label: "Gemini CLI",
      language: "json",
      body: JSON.stringify(
        { mcpServers: { kodex: { httpUrl: endpoint, headers: { Authorization: "Bearer ${KODEX_SECRET}" } } } },
        null,
        2,
      ),
      note:
        "Save as ~/.gemini/settings.json (global) or .gemini/settings.json (project). httpUrl selects Streamable HTTP; url would select SSE. Gemini CLI expands $VAR inside headers, so keep the secret in your shell environment.",
    },
    {
      id: "vscode",
      label: "VS Code",
      language: "json",
      body: JSON.stringify(
        {
          servers: {
            kodex: { type: "http", url: endpoint, headers: { Authorization: "Bearer ${input:kodex_secret}" } },
          },
          inputs: [
            { id: "kodex_secret", type: "promptString", description: "Kodex MCP auth secret", password: true },
          ],
        },
        null,
        2,
      ),
      note: "Save as .vscode/mcp.json.",
    },
    {
      id: "curl",
      label: "Verify (curl)",
      language: "bash",
      body: `curl -s -X POST ${endpoint} \\\n  -H "Authorization: Bearer ${secret}" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 400`,
      note:
        "Expect a JSON-RPC result listing 12 tools. 401 means the secret is wrong. 503 means MCP_AUTH_SECRET is unset on the server.",
    },
  ];
}

export default async function Page() {
  const [report, store, origin] = await Promise.all([
    runAllChecks({ deep: true }),
    cookies(),
    originUrl(),
  ]);

  const unlocked = isUnlocked(store.get(UI_COOKIE)?.value);
  const endpoint = `${origin}/api/mcp`;
  const secretForSnippets = unlocked ? (env.MCP_AUTH_SECRET ?? SECRET_PLACEHOLDER) : SECRET_PLACEHOLDER;

  const bySection = (s: Check["section"]) => report.checks.filter((c) => c.section === s);
  const score = (cs: Check[]) =>
    `${cs.filter((c) => c.level === "ok").length}/${cs.filter((c) => c.level !== "info").length}`;

  const statusTone = report.status === "healthy" ? "ok" : report.status === "degraded" ? "warn" : "err";
  const statusText =
    report.status === "healthy" ? "All good" : report.status === "degraded" ? "Needs attention" : "Not working";

  const firstRun = !env.GITHUB_TOKEN && !env.MCP_AUTH_SECRET;

  return (
    <main className="mx-auto w-full max-w-[900px] px-4 py-10 sm:px-6">
      <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            <span className="text-[var(--color-accent)]">⟲</span> kodex-mcp
          </h1>
          <p className="mt-1 text-sm text-[var(--color-muted)]">
            One endpoint: read repo → change code → test SQL → preview deploy → self-heal → ship.
          </p>
        </div>
        <div className="flex flex-col items-end gap-2">
          <Badge tone={statusTone}>
            v{report.version} · {statusText}
          </Badge>
          <UnlockForm unlocked={unlocked} />
        </div>
      </header>

      {firstRun ? (
        <div className="mb-6 rounded-xl border border-[var(--color-warn)] bg-[var(--color-panel)] p-4">
          <h2 className="text-sm font-semibold text-[var(--color-warn)]">First run — four things to set</h2>
          <ol className="mt-3 space-y-2 text-sm text-[var(--color-muted)]">
            <li>
              <strong className="text-[var(--color-fg)]">1.</strong> Generate a secret:{" "}
              <Code>openssl rand -hex 32</Code> → set as <Code>MCP_AUTH_SECRET</Code>.
            </li>
            <li>
              <strong className="text-[var(--color-fg)]">2.</strong> Create a GitHub{" "}
              <a
                className="underline underline-offset-2 hover:text-[var(--color-fg)]"
                href="https://github.com/settings/personal-access-tokens"
                rel="noreferrer noopener"
                target="_blank"
              >
                fine-grained PAT
              </a>{" "}
              scoped to ONE repo — Contents: read &amp; write, Metadata: read, Pull requests: read &amp;
              write → set as <Code>GITHUB_TOKEN</Code>.
            </li>
            <li>
              <strong className="text-[var(--color-fg)]">3.</strong> Set <Code>GITHUB_REPO</Code> to{" "}
              <Code>owner/name</Code>.
            </li>
            <li>
              <strong className="text-[var(--color-fg)]">4.</strong> Optional: <Code>VERCEL_TOKEN</Code> +{" "}
              <Code>VERCEL_PROJECT_ID</Code> for preview deployments.
            </li>
          </ol>
          <p className="mt-3 text-xs text-[var(--color-muted)]">
            Add them in Vercel → Settings → Environment Variables, then redeploy. This page re-checks on every
            load.
          </p>
        </div>
      ) : null}

      <div className="space-y-5">
        <Card title="1 · Configuration" right={score(bySection("config"))}>
          {bySection("config").map((c) => (
            <CheckRow key={c.id} check={c} unlocked={unlocked} />
          ))}
        </Card>

        <Card title="2 · Database sandbox" right={score(bySection("database"))}>
          {bySection("database").map((c) => (
            <CheckRow key={c.id} check={c} unlocked={unlocked} />
          ))}
        </Card>

        <Card title="3 · Security posture" right={score(bySection("security"))}>
          {bySection("security").map((c) => (
            <CheckRow key={c.id} check={c} unlocked={unlocked} />
          ))}
        </Card>

        <Card
          title="4 · Connect your AI client"
          right={
            <span className="flex items-center gap-2">
              <span className="font-mono">{endpoint.replace(/^https?:\/\//, "")}</span>
              <CopyButton value={endpoint} label="copy URL" />
            </span>
          }
        >
          <ConfigTabs snippets={snippets(endpoint, secretForSnippets)} />
          {!unlocked ? (
            <div className="px-4 py-3 text-xs text-[var(--color-muted)]">
              ðŸ”’ The secret is hidden. Use the <strong>Unlock</strong> field above to fill it into these
              snippets. Kodex never accepts a secret in a URL query parameter — that would leak it into
              browser history, <Code>Referer</Code> headers and server access logs.
            </div>
          ) : null}
        </Card>

        <Card title={`5 · Tools exposed (${ALL_TOOLS.length})`} right="~2.7k tokens of schema">
          <div className="px-4 py-4">
            <div className="flex flex-wrap gap-1.5">
              {ALL_TOOLS.map((t) => (
                <span
                  key={t.name}
                  className="rounded-md border border-[var(--color-border)] bg-[var(--color-raised)] px-2 py-1 font-mono text-[0.7rem] text-[var(--color-muted)]"
                >
                  {t.name}
                </span>
              ))}
            </div>
            <p className="mt-3 text-xs leading-relaxed text-[var(--color-muted)]">
              Branches are namespaced per assistant (<Code>claude/add-billing</Code>,{" "}
              <Code>gemini/fix-auth</Code>). Each assistant keeps one rolling{" "}
              <Code>ai/&lt;name&gt;/handoff.md</Code> and writes migrations to{" "}
              <Code>ai/&lt;name&gt;/db/</Code>, so a different AI can pick the work up cold.
            </p>
          </div>
        </Card>
      </div>

      <footer className="mt-8 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-[var(--color-muted)]">
        <a className="hover:text-[var(--color-fg)]" href="https://github.com/" rel="noreferrer noopener" target="_blank">
          GitHub
        </a>
        <span>·</span>
        <a className="hover:text-[var(--color-fg)]" href="/api/health?deep=1">
          /api/health
        </a>
        <span>·</span>
        <span>MIT</span>
        <span>·</span>
        <span>Not affiliated with Anthropic, Vercel, GitHub, Google or Supabase.</span>
      </footer>
    </main>
  );
}
