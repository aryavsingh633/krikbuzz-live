import type { ReactNode } from 'react';

export type ScoreNumberVariant = 'broadcast' | 'compact' | 'stat';

const VARIANT_CLASSES: Record<ScoreNumberVariant, string> = {
  broadcast: 'kb-score text-3xl sm:text-4xl min-w-[4ch]',
  compact: 'kb-score text-xl sm:text-2xl min-w-[3.5ch]',
  stat: 'kb-stat text-xl sm:text-2xl min-w-[2.5ch]',
};

/**
 * Bold tabular display numeral with reserved minimum width
 * to prevent layout shifts (CLS) as live scores increment (`9 -> 10 -> 100`).
 */
export function ScoreNumber({
  value,
  variant = 'broadcast',
  className = '',
  as: Tag = 'span',
}: {
  value: string | number;
  variant?: ScoreNumberVariant;
  className?: string;
  as?: 'span' | 'p' | 'div';
}) {
  return (
    <Tag className={`inline-block tabular-nums ${VARIANT_CLASSES[variant]} ${className}`}>
      {value}
    </Tag>
  );
}

export type StatCardAccent = 'default' | 'primary' | 'ai' | 'prediction' | 'live';

const STAT_ACCENT_TEXT: Record<StatCardAccent, string> = {
  default: 'text-[#222222]',
  primary: 'text-[#006B52]',
  ai: 'text-[#6D28D9]',
  prediction: 'text-[#92400E]',
  live: 'text-[#B71C1C]',
};

/**
 * Pure presentational statistics tile. Never computes or fabricates cricket metrics.
 */
export function StatCard({
  label,
  value,
  unit,
  description,
  icon,
  accent = 'default',
  className = '',
}: {
  label: string;
  value: string | number;
  unit?: string;
  description?: string;
  icon?: ReactNode;
  accent?: StatCardAccent;
  className?: string;
}) {
  return (
    <div className={`kb-card-muted flex flex-col justify-between p-3 ${className}`}>
      <div className="flex items-center justify-between gap-2">
        <p className="kb-label">{label}</p>
        {icon && (
          <span aria-hidden="true" className="text-[#666666]">
            {icon}
          </span>
        )}
      </div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <ScoreNumber value={value} variant="stat" className={STAT_ACCENT_TEXT[accent]} />
        {unit && <span className="text-xs font-medium text-[#666666]">{unit}</span>}
      </div>
      {description && <p className="mt-0.5 text-[11px] text-[#666666] tabular-nums">{description}</p>}
    </div>
  );
}

/** Responsive scroll wrapper preserving native <table> semantics without page overflow. */
export function DataTableContainer({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`kb-scrollbar-subtle w-full overflow-x-auto ${className}`}>
      {children}
    </div>
  );
}

/** Container for light-theme SVG analytics charts (zero chart library). */
export function ChartCard({
  id,
  title,
  subtitle,
  action,
  children,
  className = '',
}: {
  id?: string;
  title: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section aria-labelledby={id} className={`kb-card p-3.5 sm:p-4 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] pb-2.5">
        <div className="min-w-0">
          <h3 id={id} className="kb-heading-card">
            {title}
          </h3>
          {subtitle && <p className="mt-0.5 text-xs text-[#666666]">{subtitle}</p>}
        </div>
        {action}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}
