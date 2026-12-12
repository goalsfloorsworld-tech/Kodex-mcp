"use client";

import { useActionState } from "react";
import { type UnlockState, lockDashboard, unlockDashboard } from "@/app/actions";

export function UnlockForm({ unlocked }: { unlocked: boolean }) {
  const [state, action, pending] = useActionState<UnlockState, FormData>(unlockDashboard, {});

  if (unlocked) {
    return (
      <form action={lockDashboard}>
        <button
          type="submit"
          className="rounded-md border border-[var(--color-border)] bg-[var(--color-raised)] px-3 py-1.5 text-xs text-[var(--color-muted)] hover:text-[var(--color-fg)]"
        >
          🔓 Unlocked — lock again
        </button>
      </form>
    );
  }

  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <label className="sr-only" htmlFor="secret">
        MCP auth secret
      </label>
      <input
        id="secret"
        name="secret"
        type="password"
        autoComplete="off"
        placeholder="MCP_AUTH_SECRET"
        className="w-56 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--color-fg)] outline-none focus:border-[var(--color-accent)]"
      />
      <button
        type="submit"
        disabled={pending}
        className="rounded-md border border-[var(--color-accent)] bg-[var(--color-raised)] px-3 py-1.5 text-xs font-medium text-[var(--color-accent)] disabled:opacity-50"
      >
        {pending ? "checking…" : "🔒 Unlock"}
      </button>
      {state.error ? <span className="text-xs text-[var(--color-err)]">{state.error}</span> : null}
    </form>
  );
}
