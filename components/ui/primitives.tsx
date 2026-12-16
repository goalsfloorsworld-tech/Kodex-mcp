import type { ReactNode } from "react";

export function Card({
  title,
  right,
  children,
  className = "",
}: {
  title: string;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] ${className}`}
    >
      <header className="flex items-center justify-between gap-3 border-b border-[var(--color-border)] px-4 py-3">
        <h2 className="text-xs font-medium tracking-wide text-[var(--color-fg)]">{title}</h2>
        {right ? <div className="text-[0.72rem] text-[var(--color-muted)]">{right}</div> : null}
      </header>
      <div className="divide-y divide-[var(--color-border)]">{children}</div>
    </section>
  );
}

export function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[0.75rem] text-[var(--color-fg)]">
      {children}
    </code>
  );
}

export function Badge({
  tone,
  children,
}: {
  tone: "ok" | "warn" | "err" | "muted";
  children: ReactNode;
}) {
  const styles: Record<string, { wrap: string; dot: string }> = {
    ok: {
      wrap: "border-emerald-500/25 bg-emerald-500/10 text-emerald-300",
      dot: "bg-emerald-400",
    },
    warn: {
      wrap: "border-amber-500/25 bg-amber-500/10 text-amber-300",
      dot: "bg-amber-400",
    },
    err: {
      wrap: "border-red-500/25 bg-red-500/10 text-red-300",
      dot: "bg-red-400",
    },
    muted: {
      wrap: "border-white/10 bg-white/[0.04] text-[var(--color-muted)]",
      dot: "bg-zinc-500",
    },
  };
  const s = styles[tone] ?? styles.muted!;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[0.7rem] font-medium ${s.wrap}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot}`} aria-hidden />
      {children}
    </span>
  );
}
