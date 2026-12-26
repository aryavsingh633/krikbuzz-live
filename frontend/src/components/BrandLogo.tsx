/**
 * Original Krikbuzz Live geometric cricket-seam brand mark & wordmark.
 * Supports `header` (white text on #009270 green bar) and `light` (dark text on white cards).
 */
export function BrandMark({
  className = 'h-8 w-8',
  variant = 'header',
}: {
  className?: string;
  variant?: 'header' | 'light';
}) {
  const containerClass =
    variant === 'light'
      ? 'border-[#009270]/35 bg-[#009270]/10 text-[#009270]'
      : 'border-white/40 bg-white/15 text-white';
  const seamStroke = variant === 'light' ? '#222222' : '#FFFFFF';
  const accentStroke = variant === 'light' ? '#009270' : '#D9F5EC';

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-[var(--radius-control)] border ${containerClass} ${className}`}
    >
      <svg viewBox="0 0 24 24" fill="none" className="h-5 w-5" aria-hidden="true">
        <circle cx="12" cy="12" r="8.25" stroke="currentColor" strokeWidth="1.9" />
        <path
          d="M7.6 5.6c2.7 3.6 2.7 9.2 0 12.8"
          stroke={seamStroke}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray="1.8 2.2"
        />
        <path
          d="M16.4 5.6c-2.7 3.6-2.7 9.2 0 12.8"
          stroke={accentStroke}
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeDasharray="1.8 2.2"
        />
      </svg>
    </span>
  );
}

export function BrandLogo({
  compact = false,
  variant = 'header',
}: {
  compact?: boolean;
  variant?: 'header' | 'light';
}) {
  const mainText = variant === 'light' ? 'text-[#222222]' : 'text-white';
  const accentText = variant === 'light' ? 'text-[#009270]' : 'text-[#E6F7F2]';

  return (
    <span className="inline-flex shrink-0 items-center gap-2">
      <BrandMark variant={variant} className={compact ? 'h-7 w-7' : 'h-8 w-8'} />
      <span
        className={`font-bold tracking-tight ${mainText} ${
          compact ? 'text-[15px]' : 'text-[17px]'
        }`}
      >
        Krikbuzz{' '}
        <span className={accentText}>Live</span>
      </span>
    </span>
  );
}
