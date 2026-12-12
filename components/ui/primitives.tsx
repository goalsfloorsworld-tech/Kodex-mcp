import type { ReactNode } from "react";

export function Card({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] overflow-hidden">
      <header className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[var(--color-border)]">
        <h2 className="text-sm font-semibold tracking-wide text-[var(--color-fg)]">{title}</h2>
        {right ? <div className="text-xs text-[var(--color-muted)]">{right}</div> : null}
      </header>
      <div className="divide-y divide-[var(--color-border)]">{children}</div>
    </section>
  );
}

export function Code({ children }: { children: ReactNode }) {
  return (
    <code className="font-mono text-[0.78rem] rounded bg-[var(--color-raised)] px-1.5 py-0.5 text-[var(--color-fg)]">
      {children}
    </code>
  );
}

export function Badge({ tone, children }: { tone: "ok" | "warn" | "err" | "muted"; children: ReactNode }) {
  const colors: Record<string, string> = {
    ok: "text-[var(--color-ok)] border-[var(--color-ok)]",
    warn: "text-[var(--color-warn)] border-[var(--color-warn)]",
    err: "text-[var(--color-err)] border-[var(--color-err)]",
    muted: "text-[var(--color-muted)] border-[var(--color-border)]",
  };
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[0.7rem] font-medium ${colors[tone]}`}>
      {children}
    </span>
  );
}
