import type { Check } from "@/lib/checks";

const ICON: Record<Check["level"], string> = {
  ok: "✅",
  warn: "⚠️",
  error: "❌",
  info: "○",
};

const TONE: Record<Check["level"], string> = {
  ok: "text-[var(--color-ok)]",
  warn: "text-[var(--color-warn)]",
  error: "text-[var(--color-err)]",
  info: "text-[var(--color-muted)]",
};

export function CheckRow({ check, unlocked }: { check: Check; unlocked: boolean }) {
  const detail = unlocked && check.secretDetail
    ? `${check.detail ?? ""}${check.detail ? " · " : ""}${check.secretDetail}`
    : check.detail;

  return (
    <div className="px-4 py-3">
      <div className="flex items-start gap-3">
        <span className={`mt-0.5 shrink-0 ${TONE[check.level]}`} aria-hidden>
          {ICON[check.level]}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="text-sm font-medium">{check.label}</span>
            {detail ? (
              <span className="font-mono text-xs text-[var(--color-muted)] break-all">{detail}</span>
            ) : null}
          </div>
          {check.fix ? (
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--color-muted)]">
              <span className="text-[var(--color-accent)]">Fix:</span> {check.fix}
              {check.docUrl ? (
                <>
                  {" "}
                  <a className="underline underline-offset-2 hover:text-[var(--color-fg)]" href={check.docUrl} rel="noreferrer noopener" target="_blank">
                    open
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
