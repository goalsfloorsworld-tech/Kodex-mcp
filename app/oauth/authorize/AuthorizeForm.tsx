"use client";

import { useActionState } from "react";
import { type AuthorizeState, approveOAuthRequest } from "@/app/oauth/authorize/actions";

export function AuthorizeForm({
  alreadyUnlocked,
  clientId,
  redirectUri,
  state,
  codeChallenge,
  codeChallengeMethod,
  denyUrl,
}: {
  alreadyUnlocked: boolean;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  denyUrl: string;
}) {
  const [formState, action, pending] = useActionState<AuthorizeState, FormData>(
    approveOAuthRequest,
    {},
  );

  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="client_id" value={clientId} />
      <input type="hidden" name="redirect_uri" value={redirectUri} />
      <input type="hidden" name="state" value={state} />
      <input type="hidden" name="code_challenge" value={codeChallenge} />
      <input type="hidden" name="code_challenge_method" value={codeChallengeMethod} />

      {!alreadyUnlocked ? (
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-[var(--color-muted)]" htmlFor="oauth-dash-pw">
            Dashboard password
          </label>
          <input
            id="oauth-dash-pw"
            name="password"
            type="password"
            autoComplete="current-password"
            autoFocus
            placeholder="Enter DASHBOARD_PASSWORD"
            className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 font-mono text-xs text-[var(--color-fg)] placeholder:text-zinc-600 outline-none transition-colors focus:border-white/30"
          />
        </div>
      ) : null}

      {formState.error ? (
        <p className="text-xs text-[var(--color-err)]" role="alert">
          {formState.error}
        </p>
      ) : null}

      <div className="flex items-center gap-2.5">
        <a
          href={denyUrl}
          className="flex-1 rounded-md border border-[var(--color-border)] bg-transparent px-3 py-2 text-center text-xs font-medium text-[var(--color-muted)] transition-colors hover:border-white/20 hover:bg-white/[0.04] hover:text-[var(--color-fg)]"
        >
          Deny
        </a>
        <button
          type="submit"
          disabled={pending}
          className="flex-1 rounded-md bg-[var(--color-fg)] px-3 py-2 text-xs font-medium text-zinc-950 transition-colors hover:bg-white disabled:opacity-50"
        >
          {pending ? "Authorizing…" : "Approve access"}
        </button>
      </div>
    </form>
  );
}
