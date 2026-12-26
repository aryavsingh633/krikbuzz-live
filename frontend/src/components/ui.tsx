import type { ReactNode } from 'react';

export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from './ui/Button';
export {
  Badge,
  ConnectionBadge,
  StatusIndicator,
  StatusPill,
  type IndicatorKind,
  type StatusTone,
} from './ui/Badge';
export { Input, Textarea, type InputProps, type TextareaProps } from './ui/Input';
export {
  LoadingBlock,
  Skeleton,
  SkeletonCard,
  SkeletonScoreboard,
  SkeletonStat,
  SkeletonTable,
} from './ui/Skeleton';
export {
  ChartCard,
  DataTableContainer,
  ScoreNumber,
  StatCard,
  type ScoreNumberVariant,
  type StatCardAccent,
} from './ui/ScoreNumber';

/**
 * Visual distinction for cricket deliveries (light sports theme):
 * - Wicket: red (#D32F2F)
 * - Six: purple (#7C3AED)
 * - Four: green (#009270)
 * - Dot ball (0): light neutral surface
 * - Extras (Wd/Nb/b/lb): amber-tinted neutral badge
 * - Regular runs (1-3, etc.): clean grey pill
 */
export function getDeliveryChipClass(eventCode: string, isWicket: boolean): string {
  if (isWicket) return 'border-[#D32F2F] bg-[#D32F2F] text-white';
  if (eventCode === '6') return 'border-[#7C3AED] bg-[#7C3AED] text-white';
  if (eventCode === '4') return 'border-[#009270] bg-[#009270] text-white';
  if (
    eventCode.startsWith('Wd') ||
    eventCode.startsWith('Nb') ||
    eventCode.endsWith('b') ||
    eventCode.endsWith('lb')
  ) {
    return 'border-[#D97706]/45 bg-[#FEF3C7] text-[#92400E]';
  }
  if (eventCode === '0') return 'border-[#DDDDDD] bg-[#F5F5F5] text-[#666666]';
  return 'border-[#CCCCCC] bg-white text-[#222222]';
}

export function DeliveryChip({
  eventCode,
  isWicket,
  size = 'md',
}: {
  eventCode: string;
  isWicket: boolean;
  size?: 'sm' | 'md';
}) {
  const sizeClass =
    size === 'sm' ? 'h-6 min-w-6 px-1.5 text-[11px]' : 'h-7 min-w-8 px-1.5 text-xs';
  const label = isWicket ? `Wicket (${eventCode})` : eventCode === '0' ? 'Dot ball' : eventCode;
  return (
    <span
      title={label}
      aria-label={label}
      className={`inline-flex shrink-0 items-center justify-center rounded-[var(--radius-chip)] border font-bold tabular-nums ${sizeClass} ${getDeliveryChipClass(eventCode, isWicket)}`}
    >
      {eventCode}
    </span>
  );
}

export type CardVariant = 'default' | 'muted' | 'interactive' | 'ai' | 'prediction';

const CARD_VARIANT_CLASSES: Record<CardVariant, string> = {
  default: 'kb-card',
  muted: 'kb-card-muted',
  interactive: 'kb-card kb-card-interactive',
  ai: 'kb-card-ai',
  prediction: 'kb-card-predict',
};

/** Non-interactive surface container (never adds keyboard tabindex by default). */
export function Card({
  children,
  className = '',
  as: Tag = 'section',
  variant = 'default',
  labelledBy,
}: {
  children: ReactNode;
  className?: string;
  as?: 'section' | 'div' | 'article';
  variant?: CardVariant;
  labelledBy?: string;
}) {
  return (
    <Tag aria-labelledby={labelledBy} className={`${CARD_VARIANT_CLASSES[variant]} p-3.5 sm:p-4 ${className}`}>
      {children}
    </Tag>
  );
}

export function SectionHeader({
  id,
  title,
  subtitle,
  action,
}: {
  id?: string;
  title: string;
  subtitle?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] pb-2.5">
      <div className="min-w-0">
        <h2 id={id} className="kb-heading-card">
          {title}
        </h2>
        {subtitle && <p className="mt-0.5 text-xs text-[#666666]">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

export function ErrorBanner({
  title,
  message,
  onRetry,
  retryLabel = 'Retry',
}: {
  title?: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-card)] border border-[#D32F2F]/35 bg-[#FDECEC] px-3.5 py-2.5 text-sm text-[#7F1D1D]"
    >
      <div className="min-w-0 flex-1">
        {title && <p className="font-bold text-[#B71C1C]">{title}</p>}
        <p className={title ? 'mt-0.5 text-xs text-[#7F1D1D]' : 'text-xs text-[#7F1D1D]'}>
          {message}
        </p>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="kb-focus shrink-0 rounded-[var(--radius-control)] border border-[#D32F2F]/40 bg-white px-3 py-1.5 text-xs font-bold text-[#B71C1C] hover:bg-[#FEE2E2]"
        >
          {retryLabel}
        </button>
      )}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="kb-card-muted flex flex-col items-center justify-center px-5 py-7 text-center">
      <p className="text-sm font-bold text-[#222222]">{title}</p>
      <p className="mt-1 max-w-sm text-xs text-[#666666]">{description}</p>
      {action && <div className="mt-3.5">{action}</div>}
    </div>
  );
}
