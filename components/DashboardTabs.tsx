"use client";

import { type ReactNode, useState } from "react";

export function DashboardTabs({
  overview,
  connect,
}: {
  overview: ReactNode;
  connect: ReactNode;
}) {
  const [tab, setTab] = useState<"overview" | "connect">("overview");

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-1 border-b border-[var(--color-border)]">
        <button
          type="button"
          onClick={() => setTab("overview")}
          className={`relative px-3.5 py-2.5 text-xs font-medium transition-colors ${
            tab === "overview"
              ? "text-[var(--color-fg)]"
              : "text-[var(--color-muted)] hover:text-[var(--color-fg)]"
          }`}
        >
          Overview
          {tab === "overview" ? (
            <span className="absolute inset-x-0 -bottom-px h-0.5 bg-[var(--color-fg)]" aria-hidden />
          ) : null}
        </button>

        <button
          type="button"
          onClick={() => setTab("connect")}
          className={`relative px-3.5 py-2.5 text-xs font-medium transition-colors ${
            tab === "connect"
              ? "text-[var(--color-fg)]"
              : "text-[var(--color-muted)] hover:text-[var(--color-fg)]"
          }`}
        >
          Connect
          {tab === "connect" ? (
            <span className="absolute inset-x-0 -bottom-px h-0.5 bg-[var(--color-fg)]" aria-hidden />
          ) : null}
        </button>
      </div>

      {tab === "overview" ? overview : connect}
    </div>
  );
}
