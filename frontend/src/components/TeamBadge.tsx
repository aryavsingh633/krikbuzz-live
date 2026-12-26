import ausFlagUrl from '../assets/flags/aus.svg';
import engFlagUrl from '../assets/flags/eng.svg';
import indFlagUrl from '../assets/flags/ind.svg';
import zaFlagUrl from '../assets/flags/za.svg';

/**
 * Local SVG national flags:
 * - IND & AUS sourced from MIT-licensed `lipis/flag-icons` (`FLAG-ICONS-MIT.txt`).
 * - ENG (St George's Cross) & SA (South Africa geometric Y-pall) authored locally (4:3 ratio).
 * Zero external CDN requests — bundled locally for full offline PWA compatibility.
 */
const LOCAL_TEAM_FLAGS: Record<string, string> = {
  IND: indFlagUrl,
  AUS: ausFlagUrl,
  ENG: engFlagUrl,
  SA: zaFlagUrl,
};

/**
 * Light-theme monogram fallbacks for teams without a bundled local flag SVG.
 */
const TEAM_ACCENTS: Record<string, { bar: string; bg: string; text: string }> = {
  IND: { bar: 'bg-[#1866DB]', bg: 'bg-[#EBF3FD] border-[#1866DB]/35', text: 'text-[#124EB0]' },
  AUS: { bar: 'bg-[#D97706]', bg: 'bg-[#FEF3C7] border-[#D97706]/40', text: 'text-[#92400E]' },
  ENG: { bar: 'bg-[#D32F2F]', bg: 'bg-[#FDECEC] border-[#D32F2F]/35', text: 'text-[#B71C1C]' },
  NZ: { bar: 'bg-[#333333]', bg: 'bg-[#F5F5F5] border-[#CCCCCC]', text: 'text-[#222222]' },
  PAK: { bar: 'bg-[#009270]', bg: 'bg-[#E6F4F1] border-[#009270]/35', text: 'text-[#006B52]' },
  SA: { bar: 'bg-[#00795C]', bg: 'bg-[#E6F4F1] border-[#00795C]/35', text: 'text-[#006B52]' },
  SL: { bar: 'bg-[#1D4ED8]', bg: 'bg-[#EFF6FF] border-[#1D4ED8]/30', text: 'text-[#1E40AF]' },
  WI: { bar: 'bg-[#9F1239]', bg: 'bg-[#FFF1F2] border-[#9F1239]/30', text: 'text-[#881337]' },
  BAN: { bar: 'bg-[#047857]', bg: 'bg-[#ECFDF5] border-[#047857]/30', text: 'text-[#065F46]' },
  AFG: { bar: 'bg-[#4338CA]', bg: 'bg-[#EEF2FF] border-[#4338CA]/30', text: 'text-[#3730A3]' },
};

const FALLBACK_ACCENT = {
  bar: 'bg-[#666666]',
  bg: 'bg-[#F5F5F5] border-[#DDDDDD]',
  text: 'text-[#222222]',
};

export function TeamBadge({
  code,
  name,
  isBatting = false,
  size = 'md',
}: {
  code: string;
  name: string;
  isBatting?: boolean;
  size?: 'sm' | 'md';
}) {
  const normalized = code.trim().toUpperCase().slice(0, 4) || 'TM';
  const flagUrl = LOCAL_TEAM_FLAGS[normalized];
  const ariaLabel = `${name} (${normalized})${isBatting ? ', currently batting' : ''}`;
  const ringClass = isBatting ? 'ring-2 ring-[var(--color-accent-primary)]/45' : '';

  if (flagUrl) {
    const flagDims = size === 'sm' ? 'h-5 w-7' : 'h-[26px] w-9';
    return (
      <span
        role="img"
        aria-label={ariaLabel}
        className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-chip)] border border-[#CCCCCC] bg-[#F5F5F5] ${flagDims} ${ringClass}`}
      >
        <img
          src={flagUrl}
          alt=""
          width={36}
          height={26}
          loading="eager"
          decoding="async"
          className="h-full w-full object-cover"
        />
      </span>
    );
  }

  const accent = TEAM_ACCENTS[normalized] ?? FALLBACK_ACCENT;
  const dims = size === 'sm' ? 'h-7 w-7 text-[10px]' : 'h-9 w-9 text-xs';

  return (
    <span
      role="img"
      aria-label={ariaLabel}
      className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-control)] border font-bold tracking-wide ${dims} ${accent.bg} ${accent.text} ${ringClass}`}
    >
      <span aria-hidden="true" className={`absolute inset-x-0 top-0 h-1 ${accent.bar}`} />
      <span aria-hidden="true" className="pt-0.5">
        {normalized.slice(0, 3)}
      </span>
    </span>
  );
}
