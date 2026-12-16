"use client";

import { useActionState } from "react";
import { type ConfirmMergeState, confirmMergeAction } from "@/app/merge/actions";

export function MergeConfirmForm({
  challenge,
  mergeMethod,
  deleteBranch,
}: {
  challenge: string;
  mergeMethod: string;
  deleteBranch: boolean;
}) {
  const [state, action, pending] = useActionState<ConfirmMergeState, FormData>(confirmMergeAction, {});

  if (state.ok && state.result) {
    const { pr_number, pr_url, merge_sha, branch_deleted, warnings } = state.result;
    return (
      <div className="space-y-3 p-4">
        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/[0.06] px-3.5 py-3 text-xs text-emerald-200">
          <p className="font-medium">Pull request #{pr_number} merged successfully.</p>
          {merge_sha ? (
            <p className="mt-1 font-mono text-[0.72rem] text-emerald-300/90">
              Merge SHA: {merge_sha}
            </p>
          ) : null}
          <p className="mt-1 text-[0.72rem] text-emerald-300/80">
            {branch_deleted ? "Source branch deleted." : "Source branch retained."}
          </p>
        </div>

        {warnings.length > 0 ? (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/[0.04] px-3 py-2 text-xs text-amber-300">
            {warnings.join(" ")}
          </div>
        ) : null}

        <a
          href={pr_url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center justify-center rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3.5 py-2 text-xs font-medium text-[var(--color-fg)] transition-colors hover:border-white/25 hover:bg-white/[0.05]"
        >
          View PR on GitHub ↗
        </a>
      </div>
    );
  }

  return (
    <form action={action} className="space-y-3 p-4">
      <input type="hidden" name="challenge" value={challenge} />

      {state.error ? (
        <div
          className="rounded-md border border-red-500/30 bg-red-500/[0.06] px-3 py-2.5 text-xs text-red-300"
          role="alert"
        >
          {state.error}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-xs text-[var(--color-muted)]">
          Method: <span className="font-mono text-[var(--color-fg)]">{mergeMethod}</span> ·{" "}
          {deleteBranch ? "Deletes head branch after merge" : "Keeps head branch"}
        </span>

        <button
          type="submit"
          disabled={pending}
          className="rounded-md bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:bg-emerald-400 disabled:opacity-50 active:scale-[0.99]"
        >
          {pending ? "Merging PR…" : "Approve & Merge PR"}
        </button>
      </div>
    </form>
  );
}
