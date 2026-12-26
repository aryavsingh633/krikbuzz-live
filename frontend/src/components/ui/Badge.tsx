import type { ReactNode } from 'react';
import type { ConnectionStatus } from '../../types/realtime';

export type StatusTone =
  | 'emerald'
  | 'red'
  | 'amber'
  | 'sky'
  | 'slate'
  | 'ai'
  | 'prediction';

export type IndicatorKind =
  | 'live'
  | 'connected'
  | 'reconnecting'
  | 'offline'
  | 'completed'
  | 'pending'
  | 'locked'
  | 'success'
  | 'warning'
  | 'error'
  | 'ai'
  | 'prediction';

const TONE_CLASSES: Record<StatusTone, string> = {
  emerald: 'border-[#009270]/35 bg-[#E6F4F1] text-[#006B52]',
  red: 'border-[#D32F2F]/35 bg-[#FDECEC] text-[#B71C1C]',
  amber: 'border-[#D97706]/40 bg-[#FEF3C7] text-[#92400E]',
  sky: 'border-[#1866DB]/30 bg-[#EBF3FD] text-[#1450B0]',
  slate: 'border-[#DDDDDD] bg-[#F5F5F5] text-[#444444]',
  ai: 'border-[#7C3AED]/35 bg-[#F3EFFE] text-[#6D28D9]',
  prediction: 'border-[#D97706]/40 bg-[#FEF3C7] text-[#92400E]',
};

const INDICATOR_META: Record<
  IndicatorKind,
  { label: string; tone: StatusTone; dotClass: string }
> = {
  live: { label: 'Live', tone: 'red', dotClass: 'bg-[#D32F2F] kb-live-pulse' },
  connected: { label: 'Connected', tone: 'emerald', dotClass: 'bg-[#009270]' },
  reconnecting: { label: 'Reconnecting', tone: 'amber', dotClass: 'bg-[#D97706] kb-live-pulse' },
  offline: { label: 'Offline', tone: 'slate', dotClass: 'bg-[#666666]' },
  completed: { label: 'Completed', tone: 'slate', dotClass: 'bg-[#666666]' },
  pending: { label: 'Pending', tone: 'amber', dotClass: 'bg-[#D97706]' },
  locked: { label: 'Locked', tone: 'slate', dotClass: 'bg-[#666666]' },
  success: { label: 'Success', tone: 'emerald', dotClass: 'bg-[#009270]' },
  warning: { label: 'Warning', tone: 'amber', dotClass: 'bg-[#D97706]' },
  error: { label: 'Error', tone: 'red', dotClass: 'bg-[#D32F2F]' },
  ai: { label: 'AI', tone: 'ai', dotClass: 'bg-[#7C3AED]' },
  prediction: { label: 'Open', tone: 'prediction', dotClass: 'bg-[#D97706]' },
};

const CONNECTION_TO_INDICATOR: Record<ConnectionStatus, { kind: IndicatorKind; label: string }> = {
  connecting: { kind: 'pending', label: 'Connecting' },
  live: { kind: 'live', label: 'Live' },
  reconnecting: { kind: 'reconnecting', label: 'Reconnecting' },
  offline: { kind: 'offline', label: 'Offline' },
  error: { kind: 'error', label: 'Disconnected' },
};

export function Badge({
  tone = 'slate',
  className = '',
  children,
}: {
  tone?: StatusTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-[var(--radius-chip)] border px-2 py-0.5 text-[11px] font-bold tracking-wide ${TONE_CLASSES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

/** Semantic status pill combining colored dot + explicit readable text (never color-only). */
export function StatusIndicator({
  kind,
  label,
  announce = true,
  className = '',
}: {
  kind: IndicatorKind;
  label?: string;
  announce?: boolean;
  className?: string;
}) {
  const meta = INDICATOR_META[kind];
  return (
    <span
      role={announce ? 'status' : undefined}
      aria-live={announce ? 'polite' : undefined}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold tracking-wide ${TONE_CLASSES[meta.tone]} ${className}`}
    >
      <span aria-hidden="true" className={`h-2 w-2 rounded-full ${meta.dotClass}`} />
      <span>{label ?? meta.label}</span>
    </span>
  );
}

export function StatusPill({
  tone,
  children,
}: {
  tone: StatusTone;
  children: ReactNode;
}) {
  return <Badge tone={tone}>{children}</Badge>;
}

/** Header-safe connection pill — readable on both white panels and green top bar when styled. */
export function ConnectionBadge({
  status,
  onGreenHeader = false,
}: {
  status: ConnectionStatus;
  onGreenHeader?: boolean;
}) {
  const mapped = CONNECTION_TO_INDICATOR[status];
  if (onGreenHeader) {
    const dotColor =
      mapped.kind === 'live'
        ? 'bg-[#FF6B6B] kb-live-pulse'
        : mapped.kind === 'reconnecting' || mapped.kind === 'pending'
          ? 'bg-[#FCD34D] kb-live-pulse'
          : mapped.kind === 'error'
            ? 'bg-[#FF6B6B]'
            : 'bg-white/80';
    return (
      <span
        role="status"
        aria-live="polite"
        className="inline-flex items-center gap-1.5 rounded-full border border-white/30 bg-white/15 px-2.5 py-0.5 text-[11px] font-bold text-white"
      >
        <span aria-hidden="true" className={`h-2 w-2 rounded-full ${dotColor}`} />
        <span>{mapped.label}</span>
      </span>
    );
  }
  return <StatusIndicator kind={mapped.kind} label={mapped.label} announce />;
}
