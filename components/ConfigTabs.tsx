"use client";

import { useState } from "react";
import { BrandIcon, type ClientBrand } from "@/components/BrandIcons";
import { CopyButton } from "@/components/CopyButton";

export type Snippet = {
  id: string;
  label: string;
  brand: ClientBrand;
  language: string;
  body: string;
  note?: string;
};

export function ConfigTabs({ snippets }: { snippets: Snippet[] }) {
  const [active, setActive] = useState(snippets[0]?.id ?? "");
  const current = snippets.find((s) => s.id === active) ?? snippets[0];
  if (!current) return null;

  return (
    <div className="p-4">
      <div className="mb-3 flex flex-wrap gap-1.5 border-b border-[var(--color-border)] pb-2.5">
        {snippets.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setActive(s.id)}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
              s.id === current.id
                ? "border border-white/15 bg-white/[0.08] text-[var(--color-fg)]"
                : "border border-transparent text-[var(--color-muted)] hover:bg-white/[0.04] hover:text-[var(--color-fg)]"
            }`}
          >
            <BrandIcon brand={s.brand} size={13} />
            <span>{s.label}</span>
          </button>
        ))}
      </div>

      <div className="relative rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]">
        <div className="absolute right-2.5 top-2.5 z-10">
          <CopyButton value={current.body} label="Copy" />
        </div>
        <pre className="thin-scroll overflow-x-auto p-3.5 pr-20 font-mono text-[0.72rem] leading-relaxed text-zinc-200">
          <code>{current.body}</code>
        </pre>
      </div>

      {current.note ? (
        <p className="mt-2.5 text-xs leading-relaxed text-[var(--color-muted)]">{current.note}</p>
      ) : null}
    </div>
  );
}
