"use client";

import { useState } from "react";
import { CopyButton } from "@/components/CopyButton";

export type Snippet = { id: string; label: string; language: string; body: string; note?: string };

export function ConfigTabs({ snippets }: { snippets: Snippet[] }) {
  const [active, setActive] = useState(snippets[0]?.id ?? "");
  const current = snippets.find((s) => s.id === active) ?? snippets[0];
  if (!current) return null;

  return (
    <div className="px-4 py-4">
      <div className="mb-3 flex flex-wrap gap-1.5">
        {snippets.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setActive(s.id)}
            className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
              s.id === current.id
                ? "bg-[var(--color-raised)] text-[var(--color-fg)] border border-[var(--color-accent)]"
                : "border border-transparent text-[var(--color-muted)] hover:text-[var(--color-fg)]"
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      <div className="relative rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]">
        <div className="absolute right-2 top-2">
          <CopyButton value={current.body} label="copy snippet" />
        </div>
        <pre className="overflow-x-auto p-3 pr-24 font-mono text-[0.72rem] leading-relaxed text-[var(--color-fg)]">
          <code>{current.body}</code>
        </pre>
      </div>

      {current.note ? (
        <p className="mt-2 text-xs leading-relaxed text-[var(--color-muted)]">{current.note}</p>
      ) : null}
    </div>
  );
}
