import { formatChaseRequirement } from '../lib/match-ui';
import type { ConnectionStatus, MatchSummary } from '../types/realtime';

/**
 * Compact CSS-sticky scoreboard for mobile viewports (`< md`).
 * Positioned flush under the `h-14` (56px) green AppShell header (`top-14`).
 */
export function MobileStickyScoreboard({
  match,
  status,
  isFromCache = false,
}: {
  match: MatchSummary;
  status: ConnectionStatus;
  isFromCache?: boolean;
}) {
  const inn = match.currentInnings;
  if (!inn) return null;

  const isStale = isFromCache || status === 'offline';
  const statusDot = isStale
    ? 'bg-[var(--color-text-secondary)]'
    : match.status === 'COMPLETED'
      ? 'bg-[var(--color-text-secondary)]'
      : status === 'reconnecting' || status === 'connecting'
        ? 'bg-[var(--color-status-warning)] animate-pulse'
        : status === 'error'
          ? 'bg-[#D32F2F]'
          : 'bg-[#D32F2F] kb-live-pulse';

  const statusText = isStale
    ? 'Cached'
    : match.status === 'COMPLETED'
      ? 'Done'
      : status === 'reconnecting'
        ? 'Reconn.'
        : status === 'connecting'
          ? 'Syncing'
          : status === 'error'
            ? 'Disconn.'
            : 'Live';

  const chaseText = formatChaseRequirement({
    target: inn.target,
    runsRequired: inn.runsRequired,
    remainingLegalBalls: inn.remainingLegalBalls,
    resultSummary: match.resultSummary,
  });

  return (
    <div
      aria-label="Compact scoreboard summary"
      className="sticky top-14 z-20 -mx-3 border-b border-[#DDDDDD] bg-white px-3 py-2 shadow-sm sm:-mx-5 sm:px-5 md:hidden"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate font-[var(--font-display)] text-xs font-bold tracking-wider text-[var(--color-accent-primary-text)]">
            {inn.battingTeam}
          </span>
          <span className="font-[var(--font-score)] text-xl font-bold leading-none text-[var(--color-text-primary)] tabular-nums">
            {inn.runs}/{inn.wickets}
          </span>
          <span className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
            ({inn.overs})
          </span>
        </div>

        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-text-primary)]">
          <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${statusDot}`} />
          <span>{statusText}</span>
        </span>
      </div>

      {chaseText && (
        <p className="mt-0.5 truncate text-[11px] font-medium text-[var(--color-accent-predict-text)] tabular-nums">
          {chaseText}
        </p>
      )}
    </div>
  );
}
