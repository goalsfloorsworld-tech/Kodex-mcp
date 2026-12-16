import { useId } from "react";

export type ClientBrand = "claude" | "gemini" | "cursor" | "vscode" | "terminal";

export function ClaudeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
      <g stroke="#D97757" strokeWidth="2.1" strokeLinecap="round">
        <path d="M12 2.5V7.5" />
        <path d="M12 16.5V21.5" />
        <path d="M2.5 12H7.5" />
        <path d="M16.5 12H21.5" />
        <path d="M5.28 5.28L8.82 8.82" />
        <path d="M15.18 15.18L18.72 18.72" />
        <path d="M18.72 5.28L15.18 8.82" />
        <path d="M8.82 15.18L5.28 18.72" />
      </g>
    </svg>
  );
}

export function GeminiIcon({ size = 14 }: { size?: number }) {
  const id = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
      <defs>
        <linearGradient id={id} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="52%" stopColor="#9B72CB" />
          <stop offset="100%" stopColor="#D96570" />
        </linearGradient>
      </defs>
      <path
        d="M12 2C12.35 7.45 16.55 11.65 22 12C16.55 12.35 12.35 16.55 12 22C11.65 16.55 7.45 12.35 2 12C7.45 11.65 11.65 7.45 12 2Z"
        fill={`url(#${id})`}
      />
    </svg>
  );
}

export function CursorIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
      <path d="M12 2L20.66 7V17L12 22L3.34 17V7L12 2Z" stroke="#e4e4e7" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M12 22V12M12 12L20.66 7M12 12L3.34 7" stroke="#a1a1aa" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M12 2L20.66 7L12 12L3.34 7L12 2Z" fill="rgba(255,255,255,0.16)" />
    </svg>
  );
}

export function VSCodeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
      <path
        d="M17.5 2.5L21 4.2V19.8L17.5 21.5L9.2 14.1L5.1 17.2L3 16.1V7.9L5.1 6.8L9.2 9.9L17.5 2.5Z"
        fill="#22A7F2"
        fillOpacity="0.22"
        stroke="#38BDF8"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M17.5 2.5V21.5" stroke="#38BDF8" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function TerminalIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
      <path d="M5 7L10 12L5 17" stroke="#a1a1aa" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M12 17H19" stroke="#a1a1aa" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function BrandIcon({ brand, size = 14 }: { brand: ClientBrand; size?: number }) {
  switch (brand) {
    case "claude":
      return <ClaudeIcon size={size} />;
    case "gemini":
      return <GeminiIcon size={size} />;
    case "cursor":
      return <CursorIcon size={size} />;
    case "vscode":
      return <VSCodeIcon size={size} />;
    case "terminal":
      return <TerminalIcon size={size} />;
  }
}
