import { cookies, headers } from "next/headers";
import { refreshDashboard } from "@/app/actions";
import { CheckRow } from "@/components/CheckRow";
import { ClaudeIcon, GeminiIcon } from "@/components/BrandIcons";
import { ConfigTabs, type Snippet } from "@/components/ConfigTabs";
import { CopyButton } from "@/components/CopyButton";
import { DashboardTabs } from "@/components/DashboardTabs";
import { KodexLogo } from "@/components/KodexLogo";
import { UnlockForm } from "@/components/UnlockForm";
import { Badge, Card, Code } from "@/components/ui/primitives";
import { OAUTH_STATIC_CLIENT_ID, deriveOAuthClientSecret } from "@/lib/auth/oauth";
import { type Check, runAllChecks } from "@/lib/checks";
import { UI_COOKIE, isDashboardConfigured, isUnlocked } from "@/lib/checks/unlock";
import { MIN_DASHBOARD_PASSWORD_LEN, resolveRuntimeConfig } from "@/lib/config/runtime";
import { estimateToolsTokens, getActiveTools } from "@/lib/mcp/register";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SECRET_PLACEHOLDER = "<YOUR_MCP_AUTH_SECRET>";

async function originUrl(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

function snippets(endpoint: string, secret: string, toolCount: number): Snippet[] {
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      brand: "claude",
      language: "bash",
      body: `claude mcp add --transport http kodex \\\n  ${endpoint} \\\n  --header "Authorization: Bearer ${secret}"`,
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      brand: "claude",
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
        "Add to claude_desktop_config.json (macOS: ~/Library/Application Support/Claude/, Windows: %APPDATA%\\Claude\\). If your build offers a custom connector, use OAuth 2.0 on the left.",
    },
    {
      id: "cursor",
      label: "Cursor",
      brand: "cursor",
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
      brand: "gemini",
      language: "json",
      body: JSON.stringify(
        { mcpServers: { kodex: { httpUrl: endpoint, headers: { Authorization: "Bearer ${KODEX_SECRET}" } } } },
        null,
        2,
      ),
      note:
        "Save as ~/.gemini/settings.json (global) or .gemini/settings.json (project). httpUrl selects Streamable HTTP; Gemini CLI expands $VAR from your shell environment.",
    },
    {
      id: "vscode",
      label: "VS Code",
      brand: "vscode",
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
      brand: "terminal",
      language: "bash",
      body: `curl -s -X POST ${endpoint} \\\n  -H "Authorization: Bearer ${secret}" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 400`,
      note:
        `Expect a JSON-RPC result listing ${toolCount} active tool${toolCount === 1 ? "" : "s"}. 401 means the secret is wrong. 503 means MCP_AUTH_SECRET is unset on the server.`,
    },
  ];
}

export default async function Page() {
  const store = await cookies();
  const dashboardConfigured = isDashboardConfigured();
  const unlocked = dashboardConfigured && isUnlocked(store.get(UI_COOKIE)?.value);

  // Fail-closed: render ONLY the minimalist lock/setup screen when DASHBOARD_PASSWORD
  // is missing or the session cookie is absent/invalid. Never run health checks or reveal config.
  if (!dashboardConfigured) {
    return (
      <main className="mx-auto flex min-h-[100dvh] w-full max-w-[420px] flex-col justify-center px-6 py-12">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-6">
          <div className="mb-5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <KodexLogo size={22} />
              <span className="text-sm font-semibold tracking-tight">kodex-mcp</span>
            </div>
            <Badge tone="err">Setup required</Badge>
          </div>
          <h1 className="text-base font-medium text-[var(--color-fg)]">Dashboard password not set</h1>
          <p className="mt-2 text-xs leading-relaxed text-[var(--color-muted)]">
            Set <Code>DASHBOARD_PASSWORD</Code> (minimum {MIN_DASHBOARD_PASSWORD_LEN} characters) in Vercel
            Environment Variables and redeploy to unlock this console.
          </p>
          <p className="mt-3 text-[0.7rem] text-zinc-500">
            Env-only authentication · Separate from MCP_AUTH_SECRET
          </p>
        </div>
      </main>
    );
  }

  if (!unlocked) {
    return (
      <main className="mx-auto flex min-h-[100dvh] w-full max-w-[380px] flex-col justify-center px-6 py-12">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-6">
          <div className="mb-6 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <KodexLogo size={22} />
              <span className="text-sm font-semibold tracking-tight">kodex-mcp</span>
            </div>
            <Badge tone="muted">Locked</Badge>
          </div>

          <h1 className="text-base font-medium tracking-tight text-[var(--color-fg)]">Sign in to console</h1>
          <p className="mt-1 mb-5 text-xs text-[var(--color-muted)]">
            Self-hosted multi-repo MCP control plane
          </p>

          <UnlockForm unlocked={false} />

          <p className="mt-5 border-t border-[var(--color-border)] pt-3.5 text-[0.7rem] text-zinc-500">
            HttpOnly · SameSite=Strict session · Env-only credentials
          </p>
        </div>
      </main>
    );
  }

  const [report, origin] = await Promise.all([
    runAllChecks({ deep: true }),
    originUrl(),
  ]);
  const config = resolveRuntimeConfig();
  const activeTools = getActiveTools(config);
  const schemaTokens = estimateToolsTokens(activeTools);

  const endpoint = `${origin}/api/mcp`;
  const secretForSnippets = config.mcpAuthSecret ?? SECRET_PLACEHOLDER;
  const oauthClientSecret = config.mcpAuthSecret
    ? deriveOAuthClientSecret(config.mcpAuthSecret)
    : "<SET_MCP_AUTH_SECRET_FIRST>";
  const authHeaderValue = `Bearer ${secretForSnippets}`;
  const isHttps = endpoint.startsWith("https://");

  const bySection = (s: Check["section"]) => report.checks.filter((c) => c.section === s);
  const score = (cs: Check[]) =>
    `${cs.filter((c) => c.level === "ok").length}/${cs.filter((c) => c.level !== "info").length}`;

  const statusTone = report.status === "healthy" ? "ok" : report.status === "degraded" ? "warn" : "err";
  const statusText =
    report.status === "healthy" ? "Healthy" : report.status === "degraded" ? "Needs attention" : "Not working";

  const firstRun = !config.capabilities.mcpAuthConfigured && !config.capabilities.githubConnected;
  const hiddenNotes: string[] = [];
  if (!config.capabilities.githubConnected) {
    hiddenNotes.push("GitHub tools hidden (set GITHUB_TOKEN to enable).");
  }
  if (!config.capabilities.vercelConnected) {
    hiddenNotes.push("Vercel preview tools hidden (set KODEX_VERCEL_TOKEN to enable).");
  }
  if (!config.capabilities.dbToolsAvailable) {
    hiddenNotes.push("DB sandbox tools hidden (set GITHUB_TOKEN or STAGING_DB_URL to enable).");
  }
  if (config.capabilities.githubConnected && !config.capabilities.allowMerge) {
    hiddenNotes.push("merge_pr hidden (set ALLOW_MERGE=true to enable gated 1-click /merge approval).");
  }

  const shownRepos = (report.repos ?? []).slice(0, 15);
  const totalRepos = report.totalRepos ?? 0;
  const vercelLinkedCount = (report.repos ?? []).filter((r) => Boolean(r.vercel_project_id)).length;

  const overviewView = (
    <div className="space-y-5">
      {firstRun ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.04] p-4">
          <h2 className="text-xs font-semibold text-amber-300">First-run setup</h2>
          <div className="mt-2 grid grid-cols-1 gap-2 text-xs text-[var(--color-muted)] md:grid-cols-3">
            <div>
              <span className="font-medium text-[var(--color-fg)]">1. MCP secret:</span> Run{" "}
              <Code>openssl rand -hex 32</Code> → <Code>MCP_AUTH_SECRET</Code>
            </div>
            <div>
              <span className="font-medium text-[var(--color-fg)]">2. GitHub PAT:</span> Contents RW, Metadata R,
              PRs RW → <Code>GITHUB_TOKEN</Code>
            </div>
            <div>
              <span className="font-medium text-[var(--color-fg)]">3. Optional previews:</span> Vercel account token
              → <Code>KODEX_VERCEL_TOKEN</Code>
            </div>
          </div>
        </div>
      ) : null}

      {/* Full-width summary strip */}
      <section className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] px-4 py-3.5">
          <div className="text-[0.7rem] text-[var(--color-muted)]">MCP Endpoint</div>
          <div className="mt-1 flex items-center justify-between gap-2">
            <span className="truncate font-mono text-xs font-medium text-[var(--color-fg)]">/api/mcp</span>
            <Badge tone={config.capabilities.mcpAuthConfigured ? "ok" : "err"}>
              {config.capabilities.mcpAuthConfigured ? "Auth ready" : "503 Unset"}
            </Badge>
          </div>
        </div>

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] px-4 py-3.5">
          <div className="text-[0.7rem] text-[var(--color-muted)]">Repositories</div>
          <div className="mt-1 flex items-baseline justify-between gap-2">
            <span className="text-lg font-semibold tracking-tight text-[var(--color-fg)]">
              {config.capabilities.githubConnected ? totalRepos : "—"}
            </span>
            <span className="font-mono text-[0.7rem] text-[var(--color-muted)]">
              {config.capabilities.githubConnected ? "pushable" : "GitHub disconnected"}
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] px-4 py-3.5">
          <div className="text-[0.7rem] text-[var(--color-muted)]">Vercel Auto-Match</div>
          <div className="mt-1 flex items-baseline justify-between gap-2">
            <span className="text-lg font-semibold tracking-tight text-[var(--color-fg)]">
              {config.capabilities.vercelConnected ? vercelLinkedCount : "—"}
            </span>
            <span className="font-mono text-[0.7rem] text-[var(--color-muted)]">
              {config.capabilities.vercelConnected ? "linked projects" : "disconnected"}
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] px-4 py-3.5">
          <div className="text-[0.7rem] text-[var(--color-muted)]">Exposed MCP Tools</div>
          <div className="mt-1 flex items-baseline justify-between gap-2">
            <span className="text-lg font-semibold tracking-tight text-[var(--color-fg)]">
              {activeTools.length}
            </span>
            <span className="font-mono text-[0.7rem] text-[var(--color-muted)]">
              ~{(schemaTokens / 1000).toFixed(1)}k tokens
            </span>
          </div>
        </div>
      </section>

      {/* Full-width 12-column responsive layout */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-5 lg:col-span-5">
          <Card title="Configuration" right={score(bySection("config"))}>
            {bySection("config").map((c) => (
              <CheckRow key={c.id} check={c} unlocked={true} />
            ))}
          </Card>

          <Card title="Database sandbox" right={score(bySection("database"))}>
            {bySection("database").map((c) => (
              <CheckRow key={c.id} check={c} unlocked={true} />
            ))}
          </Card>

          <Card title="Security posture" right={score(bySection("security"))}>
            {bySection("security").map((c) => (
              <CheckRow key={c.id} check={c} unlocked={true} />
            ))}
          </Card>
        </div>

        <div className="space-y-5 lg:col-span-7">
          {config.capabilities.githubConnected ? (
            <Card
              title="Connected repositories"
              right={`${totalRepos} pushable${totalRepos > 15 ? " · showing 15" : ""}`}
            >
              {shownRepos.length === 0 ? (
                <div className="px-4 py-3 text-xs text-[var(--color-muted)]">
                  No pushable repositories detected for this token. Use <Code>create_repo</Code> or grant repo
                  write access to <Code>GITHUB_TOKEN</Code>.
                </div>
              ) : (
                shownRepos.map((repo) => (
                  <div
                    key={repo.full_name}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                      <span className="font-mono text-xs text-[var(--color-fg)]">{repo.full_name}</span>
                      <span className="text-[0.7rem] text-zinc-500">
                        {repo.default_branch} · {repo.private ? "private" : "public"}
                      </span>
                    </div>
                    {repo.vercel_project_id ? (
                      <Badge tone="ok">Vercel · {repo.vercel_project_name}</Badge>
                    ) : (
                      <Badge tone="muted">GitHub only</Badge>
                    )}
                  </div>
                ))
              )}
              {totalRepos > 15 ? (
                <div className="px-4 py-2.5 text-xs text-[var(--color-muted)]">
                  + {totalRepos - 15} more accessible via <Code>list_repos</Code>
                </div>
              ) : null}
            </Card>
          ) : null}

          <Card
            title={`Tools exposed (${activeTools.length})`}
            right={`~${(schemaTokens / 1000).toFixed(1)}k tokens`}
          >
            <div className="p-4">
              <div className="flex flex-wrap gap-1.5">
                {activeTools.map((t) => (
                  <span
                    key={t.name}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 font-mono text-[0.7rem] text-zinc-300"
                  >
                    {t.name}
                  </span>
                ))}
              </div>
              {hiddenNotes.length > 0 ? (
                <p className="mt-3 text-xs leading-relaxed text-[var(--color-muted)]">
                  {hiddenNotes.join(" ")}
                </p>
              ) : null}
              <p className="mt-3 text-xs leading-relaxed text-[var(--color-muted)]">
                Branches are namespaced per assistant (<Code>claude/add-billing</Code>,{" "}
                <Code>gemini/fix-auth</Code>), with rolling handoffs at <Code>ai/&lt;name&gt;/handoff.md</Code>{" "}
                and migrations in <Code>ai/&lt;name&gt;/db/</Code>.
              </p>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );

  const connectView = (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
      <div className="space-y-5 lg:col-span-5">
        <Card
          title="Web Connectors (OAuth 2.0)"
          right={
            <span className="inline-flex items-center gap-2">
              <GeminiIcon size={14} />
              <ClaudeIcon size={14} />
              <span>Gemini · Claude Web</span>
            </span>
          }
        >
          <div className="space-y-4 p-4">
            {!config.mcpAuthSecret ? (
              <div className="rounded-md border border-amber-500/30 bg-amber-500/[0.04] px-3 py-2.5 text-xs text-[var(--color-warn)]">
                <Code>MCP_AUTH_SECRET</Code> is not set yet. Add it in Vercel Environment Variables and redeploy before
                connecting an AI client.
              </div>
            ) : null}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--color-fg)]">MCP server URL</span>
                <CopyButton value={endpoint} label="Copy URL" />
              </div>
              <div className="thin-scroll overflow-x-auto whitespace-nowrap rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 font-mono text-xs text-zinc-200">
                {endpoint}
              </div>
              {!isHttps ? (
                <p className="text-[0.7rem] text-amber-300">
                  Gemini Web requires an <Code>https://</Code> URL. Deploy to Vercel to get your live HTTPS endpoint.
                </p>
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--color-fg)]">OAuth Client ID</span>
                  <CopyButton value={OAUTH_STATIC_CLIENT_ID} label="Copy" />
                </div>
                <div className="thin-scroll overflow-x-auto whitespace-nowrap rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 font-mono text-xs text-zinc-200">
                  {OAUTH_STATIC_CLIENT_ID}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--color-fg)]">OAuth Client Secret</span>
                  <CopyButton value={oauthClientSecret} label="Copy" />
                </div>
                <div className="thin-scroll overflow-x-auto whitespace-nowrap rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 font-mono text-xs text-zinc-200">
                  {oauthClientSecret}
                </div>
              </div>
            </div>
          </div>

          <div className="space-y-2 p-4 text-xs text-[var(--color-muted)]">
            <div className="flex items-center gap-2 font-medium text-[var(--color-fg)]">
              <GeminiIcon size={14} />
              <span>How to connect in Gemini Web</span>
            </div>
            <ol className="list-inside list-decimal space-y-1.5 leading-relaxed">
              <li>
                Paste <strong className="text-[var(--color-fg)]">MCP server URL</strong> above.
              </li>
              <li>
                Click <strong className="text-[var(--color-fg)]">Additional settings → Show more</strong>, paste{" "}
                <strong className="text-[var(--color-fg)]">Client ID</strong> and{" "}
                <strong className="text-[var(--color-fg)]">Client secret</strong> (or leave blank for auto-register),
                then click <strong className="text-[var(--color-fg)]">Next</strong>.
              </li>
              <li>
                In the popup, approve access with your <Code>DASHBOARD_PASSWORD</Code> — Gemini handles tokens
                automatically with no Supabase or Google login needed.
              </li>
            </ol>
          </div>
        </Card>

        <Card title="Direct Bearer Auth" right="Static header · Custom API clients">
          <div className="space-y-4 p-4">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--color-fg)]">Bearer token</span>
                <CopyButton value={secretForSnippets} label="Copy token" />
              </div>
              <div className="thin-scroll overflow-x-auto whitespace-nowrap rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 font-mono text-xs text-zinc-200">
                {secretForSnippets}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--color-fg)]">Authorization header</span>
                <CopyButton value={`Authorization: ${authHeaderValue}`} label="Copy header" />
              </div>
              <div className="thin-scroll overflow-x-auto whitespace-nowrap rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 font-mono text-xs text-zinc-200">
                Authorization: {authHeaderValue}
              </div>
            </div>
          </div>
        </Card>
      </div>

      <div className="space-y-5 lg:col-span-7">
        <Card
          title="CLI & editor setup"
          right={
            <span className="flex items-center gap-2">
              <span className="hidden font-mono sm:inline">{endpoint.replace(/^https?:\/\//, "")}</span>
              <CopyButton value={endpoint} label="Copy URL" />
            </span>
          }
        >
          <ConfigTabs snippets={snippets(endpoint, secretForSnippets, activeTools.length)} />
        </Card>
      </div>
    </div>
  );

  return (
    <div className="min-h-[100dvh] w-full">
      <header className="border-b border-[var(--color-border)] bg-[var(--color-panel)]/60">
        <div className="flex w-full flex-wrap items-center justify-between gap-4 px-5 py-4 sm:px-8 lg:px-10">
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex items-center gap-2.5 text-base font-semibold tracking-tight text-[var(--color-fg)]">
              <KodexLogo size={24} />
              kodex-mcp
            </span>
            <span className="font-mono text-[0.7rem] text-zinc-500">v{report.version}</span>
            <Badge tone={statusTone}>{statusText}</Badge>
          </div>

          <div className="flex items-center gap-2">
            <form action={refreshDashboard}>
              <button
                type="submit"
                className="rounded-md border border-[var(--color-border)] bg-transparent px-3 py-1.5 text-xs font-medium text-[var(--color-muted)] transition-colors hover:border-white/20 hover:bg-white/[0.04] hover:text-[var(--color-fg)] active:scale-[0.98]"
              >
                Re-run checks
              </button>
            </form>
            <UnlockForm unlocked={true} />
          </div>
        </div>
      </header>

      <main className="w-full space-y-5 px-5 py-5 sm:px-8 lg:px-10">
        <DashboardTabs overview={overviewView} connect={connectView} />

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)] pt-5 text-xs text-zinc-500">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <a className="hover:text-[var(--color-fg)]" href="/api/health?deep=1">
              /api/health
            </a>
            <span>·</span>
            <span>MIT</span>
          </div>
          <span>Not affiliated with Anthropic, Vercel, GitHub, Google or Supabase.</span>
        </footer>
      </main>
    </div>
  );
}
