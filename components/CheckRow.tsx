import type { Check } from "@/lib/checks";

const DOT: Record<Check["level"], string> = {
  ok: "bg-emerald-400",
  warn: "bg-amber-400",
  error: "bg-red-400",
  info: "bg-zinc-600",
};

export function CheckRow({ check, unlocked }: { check: Check; unlocked: boolean }) {
  const detail = unlocked && check.secretDetail
    ? `${check.detail ?? ""}${check.detail ? " · " : ""}${check.secretDetail}`
    : check.detail;

  return (
    <div className="px-4 py-3">
      <div className="flex items-start gap-3">
        <span
          className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${DOT[check.level]}`}
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <span className="text-[0.8125rem] font-medium text-[var(--color-fg)]">{check.label}</span>
            {detail ? (
              <span className="font-mono text-[0.72rem] text-[var(--color-muted)] break-all">{detail}</span>
            ) : null}
          </div>
          {check.fix ? (
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--color-muted)]">
              {check.fix}
              {check.docUrl ? (
                <>
                  {" "}
                  <a
                    className="text-[var(--color-fg)] underline decoration-white/25 underline-offset-4 hover:decoration-white/60"
                    href={check.docUrl}
                    rel="noreferrer noopener"
                    target="_blank"
                  >
                    Open settings ↗
                  </a>
                </>
              ) : null}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
