import { cookies } from "next/headers";
import { AuthorizeForm } from "@/app/oauth/authorize/AuthorizeForm";
import { KodexLogo } from "@/components/KodexLogo";
import { Badge } from "@/components/ui/primitives";
import { verifyClientRedirect } from "@/lib/auth/oauth";
import { UI_COOKIE, isDashboardConfigured, isUnlocked } from "@/lib/checks/unlock";
import { resolveRuntimeConfig } from "@/lib/config/runtime";

export const dynamic = "force-dynamic";
export const revalidate = 0;

type SearchRecord = Record<string, string | string[] | undefined>;

function first(v: string | string[] | undefined): string {
  return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
}

export default async function OAuthAuthorizePage({
  searchParams,
}: {
  searchParams: Promise<SearchRecord>;
}) {
  const sp = await searchParams;
  const responseType = first(sp.response_type);
  const clientId = first(sp.client_id);
  const redirectUri = first(sp.redirect_uri);
  const stateParam = first(sp.state);
  const codeChallenge = first(sp.code_challenge);
  const codeChallengeMethod = first(sp.code_challenge_method);

  const config = resolveRuntimeConfig();
  const dashboardOk = isDashboardConfigured();

  if (!dashboardOk || !config.capabilities.mcpAuthConfigured || !config.mcpAuthSecret) {
    return (
      <main className="mx-auto flex min-h-[100dvh] w-full max-w-[420px] flex-col justify-center px-6 py-12">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-6">
          <div className="mb-4 flex items-center justify-between">
            <span className="flex items-center gap-2 text-sm font-semibold">
              <KodexLogo size={20} /> kodex-mcp
            </span>
            <Badge tone="err">Misconfigured</Badge>
          </div>
          <p className="text-xs leading-relaxed text-[var(--color-muted)]">
            Both DASHBOARD_PASSWORD and MCP_AUTH_SECRET must be set in Vercel Environment Variables before OAuth
            connections can be authorized.
          </p>
        </div>
      </main>
    );
  }

  let validationError: string | null = null;
  let clientName = "MCP Client";
  if (responseType !== "code") {
    validationError = `Unsupported response_type "${responseType || "(empty)"}". Expected "code".`;
  } else if (!clientId || !redirectUri) {
    validationError = "Missing required client_id or redirect_uri query parameters.";
  } else {
    const check = verifyClientRedirect(config.mcpAuthSecret, clientId, redirectUri);
    if (!check.ok) validationError = check.error;
    else if (check.clientName) clientName = check.clientName;
  }

  if (validationError) {
    return (
      <main className="mx-auto flex min-h-[100dvh] w-full max-w-[440px] flex-col justify-center px-6 py-12">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-6">
          <div className="mb-4 flex items-center justify-between">
            <span className="flex items-center gap-2 text-sm font-semibold">
              <KodexLogo size={20} /> kodex-mcp
            </span>
            <Badge tone="err">Invalid request</Badge>
          </div>
          <p className="text-xs leading-relaxed text-[var(--color-muted)]">{validationError}</p>
        </div>
      </main>
    );
  }

  const store = await cookies();
  const alreadyUnlocked = isUnlocked(store.get(UI_COOKIE)?.value);
  const redirectHost = new URL(redirectUri).host;
  const denyTarget = new URL(redirectUri);
  denyTarget.searchParams.set("error", "access_denied");
  if (stateParam) denyTarget.searchParams.set("state", stateParam);

  return (
    <main className="mx-auto flex min-h-[100dvh] w-full max-w-[420px] flex-col justify-center px-6 py-12">
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-6">
        <div className="mb-5 flex items-center justify-between gap-3">
          <span className="flex items-center gap-2.5 text-sm font-semibold tracking-tight">
            <KodexLogo size={22} /> kodex-mcp
          </span>
          <Badge tone="warn">OAuth consent</Badge>
        </div>

        <h1 className="text-base font-medium text-[var(--color-fg)]">Authorize {clientName}</h1>
        <p className="mt-1.5 text-xs leading-relaxed text-[var(--color-muted)]">
          Grant this client access to your connected GitHub repositories, Vercel previews, and database sandbox on{" "}
          <span className="font-mono text-[var(--color-fg)]">/api/mcp</span>.
        </p>

        <div className="my-4 space-y-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3.5 py-3 text-xs">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[var(--color-muted)]">Redirect host</span>
            <span className="truncate font-mono text-[var(--color-fg)]">{redirectHost}</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-[var(--color-muted)]">Client ID</span>
            <span className="max-w-[200px] truncate font-mono text-zinc-300">{clientId}</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-[var(--color-muted)]">PKCE</span>
            <span className="font-mono text-zinc-300">{codeChallenge ? "S256" : "None"}</span>
          </div>
        </div>

        <AuthorizeForm
          alreadyUnlocked={alreadyUnlocked}
          clientId={clientId}
          redirectUri={redirectUri}
          state={stateParam}
          codeChallenge={codeChallenge}
          codeChallengeMethod={codeChallengeMethod}
          denyUrl={denyTarget.toString()}
        />

        <p className="mt-4 border-t border-[var(--color-border)] pt-3 text-[0.7rem] text-zinc-500">
          Tokens are signed with MCP_AUTH_SECRET and revoked immediately if you rotate it.
        </p>
      </div>
    </main>
  );
}
