import type { ReactNode } from 'react';
import type { ConnectionStatus } from '../types/realtime';

const CONNECTION_META: Record<
  ConnectionStatus,
  { label: string; dotClass: string; badgeClass: string }
> = {
  connecting: {
    label: 'Connecting',
    dotClass: 'bg-amber-400 animate-pulse',
    badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
  },
  live: {
    label: 'Live',
    dotClass: 'bg-red-500 animate-pulse',
    badgeClass: 'border-red-500/40 bg-red-500/15 text-red-200',
  },
  reconnecting: {
    label: 'Reconnecting',
    dotClass: 'bg-amber-400 animate-pulse',
    badgeClass: 'border-amber-500/35 bg-amber-500/10 text-amber-200',
  },
  offline: {
    label: 'Offline',
    dotClass: 'bg-slate-400',
    badgeClass: 'border-slate-700 bg-slate-800/80 text-slate-300',
  },
  error: {
    label: 'Disconnected',
    dotClass: 'bg-red-500',
    badgeClass: 'border-red-500/35 bg-red-950/50 text-red-200',
  },
};

export function ConnectionBadge({ status }: { status: ConnectionStatus }) {
  const meta = CONNECTION_META[status];
  return (
    <span
      role="status"
      aria-live="polite"
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold tracking-wide ${meta.badgeClass}`}
    >
      <span aria-hidden="true" className={`h-2 w-2 rounded-full ${meta.dotClass}`} />
      <span>{meta.label}</span>
    </span>
  );
}

/** Visual distinction for cricket deliveries: W=red, 6=emerald, 4=sky, extras=amber, dot=muted, 1-3=slate. */
export function getDeliveryChipClass(eventCode: string, isWicket: boolean): string {
  if (isWicket) return 'border-red-500/60 bg-red-500/20 text-red-200';
  if (eventCode === '6') return 'border-emerald-400/60 bg-emerald-500/20 text-emerald-200';
  if (eventCode === '4') return 'border-sky-400/60 bg-sky-500/20 text-sky-200';
  if (
    eventCode.startsWith('Wd') ||
    eventCode.startsWith('Nb') ||
    eventCode.endsWith('b') ||
    eventCode.endsWith('lb')
  ) {
    return 'border-amber-400/50 bg-amber-500/15 text-amber-200';
  }
  if (eventCode === '0') return 'border-slate-700/80 bg-slate-800/60 text-slate-300';
  return 'border-slate-600/80 bg-slate-800 text-slate-100';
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
    size === 'sm' ? 'h-7 min-w-7 px-1.5 text-[11px]' : 'h-8 min-w-10 px-2 text-xs';
  const label = isWicket ? `Wicket (${eventCode})` : eventCode === '0' ? 'Dot ball' : eventCode;
  return (
    <span
      title={label}
      aria-label={label}
      className={`inline-flex shrink-0 items-center justify-center rounded-md border font-bold tabular-nums ${sizeClass} ${getDeliveryChipClass(eventCode, isWicket)}`}
    >
      {eventCode}
    </span>
  );
}

export function Card({
  children,
  className = '',
  as: Tag = 'section',
  labelledBy,
}: {
  children: ReactNode;
  className?: string;
  as?: 'section' | 'div' | 'article';
  labelledBy?: string;
}) {
  return (
    <Tag aria-labelledby={labelledBy} className={`kb-card p-4 sm:p-5 ${className}`}>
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
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-pitch-800/90 pb-3">
      <div className="min-w-0">
        <h2 id={id} className="text-sm font-semibold tracking-wide text-slate-100">
          {title}
        </h2>
        {subtitle && <p className="mt-0.5 text-xs text-slate-400">{subtitle}</p>}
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
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/35 bg-red-950/35 px-4 py-3 text-sm text-red-100"
    >
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold text-red-200">{title}</p>}
        <p className={title ? 'mt-0.5 text-xs text-red-100/85' : 'text-xs text-red-100/90'}>
          {message}
        </p>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="kb-focus shrink-0 rounded-lg border border-red-400/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-100 transition hover:bg-red-500/25"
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
    <div className="kb-card-muted flex flex-col items-center justify-center px-5 py-8 text-center">
      <p className="text-sm font-semibold text-slate-200">{title}</p>
      <p className="mt-1 max-w-sm text-xs text-slate-400">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function LoadingBlock({ label = 'Loading…', rows = 3 }: { label?: string; rows?: number }) {
  return (
    <div aria-busy="true" aria-label={label} className="space-y-3 py-2">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className={`h-4 animate-pulse rounded bg-pitch-800/80 ${i === 0 ? 'w-1/2' : i === 1 ? 'w-full' : 'w-4/5'}`}
        />
      ))}
    </div>
  );
}

export function StatusPill({
  tone,
  children,
}: {
  tone: 'emerald' | 'red' | 'amber' | 'sky' | 'slate';
  children: ReactNode;
}) {
  const toneClass: Record<typeof tone, string> = {
    emerald: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300',
    red: 'border-red-500/40 bg-red-500/15 text-red-200',
    amber: 'border-amber-500/35 bg-amber-500/12 text-amber-200',
    sky: 'border-sky-500/35 bg-sky-500/12 text-sky-200',
    slate: 'border-slate-700 bg-slate-800/80 text-slate-300',
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold tracking-wide ${toneClass[tone]}`}
    >
      {children}
    </span>
  );
}
