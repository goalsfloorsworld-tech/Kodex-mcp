export function KodexLogo({ size = 22, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect x="1" y="1" width="30" height="30" rx="7.5" fill="#09090b" stroke="#27272a" strokeWidth="1.5" />
      <path d="M9.5 9.5V22.5" stroke="#fafafa" strokeWidth="2.75" strokeLinecap="round" />
      <path
        d="M19 9.5L12.5 16L19 22.5"
        stroke="#fafafa"
        strokeWidth="2.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="22.5" cy="16" r="1.8" fill="#34d399" />
    </svg>
  );
}
