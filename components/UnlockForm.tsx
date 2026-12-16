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
          className="rounded-md border border-[var(--color-border)] bg-transparent px-3 py-1.5 text-xs font-medium text-[var(--color-muted)] transition-colors hover:border-white/20 hover:bg-white/[0.04] hover:text-[var(--color-fg)] active:scale-[0.98]"
        >
          Lock
        </button>
      </form>
    );
  }

  return (
    <form action={action} className="space-y-3">
      <div className="space-y-1.5">
        <label className="block text-xs font-medium text-[var(--color-muted)]" htmlFor="dashboard-password">
          Dashboard password
        </label>
        <input
          id="dashboard-password"
          name="password"
          type="password"
          autoComplete="current-password"
          autoFocus
          placeholder="Enter password"
          className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 font-mono text-xs text-[var(--color-fg)] placeholder:text-zinc-600 outline-none transition-colors focus:border-white/30"
        />
      </div>

      {state.error ? (
        <p className="text-xs text-[var(--color-err)]" role="alert">
          {state.error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={pending}
        className="w-full rounded-md bg-[var(--color-fg)] px-3.5 py-2 text-xs font-medium text-zinc-950 transition-colors hover:bg-white disabled:opacity-50 active:scale-[0.99]"
      >
        {pending ? "Verifying…" : "Continue"}
      </button>
    </form>
  );
}
