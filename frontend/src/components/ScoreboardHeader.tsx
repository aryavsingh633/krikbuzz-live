import { useEffect, useRef, useState } from 'react';
import { formatSyncedAt } from '../lib/pwa';
import type { ConnectionStatus, MatchSummary } from '../types/realtime';
import { ConnectionBadge, StatusPill } from './ui';

export interface ScoreboardHeaderProps {
  match: MatchSummary;
  status: ConnectionStatus;
  lastAppliedSeq: number;
  isFromCache?: boolean;
  snapshotSyncedAt?: string | null;
  errorMessage: string | null;
  onRetry: () => void;
}

/**
 * Authoritative live scoreboard card rendered exclusively from canonical backend/WS fields.
 * - Never derives competing cricket statistics independently of the scoring engine.
 * - Briefly surfaces a subtle banner when the simulated match rolls into a new cycle.
 * - Uses polite status announcement sparingly (only cycle transitions / connection errors),
 *   never announcing every rapidly changing delivery.
 */
export function ScoreboardHeader({
  match,
  status,
  lastAppliedSeq,
  isFromCache = false,
  snapshotSyncedAt = null,
  errorMessage,
  onRetry,
}: ScoreboardHeaderProps) {
  const innings = match.currentInnings;
  const prevCycleRef = useRef<number>(match.cycleNumber);
  const [cycleNotice, setCycleNotice] = useState<string | null>(null);

  useEffect(() => {
    if (prevCycleRef.current !== match.cycleNumber) {
      const prev = prevCycleRef.current;
      prevCycleRef.current = match.cycleNumber;
      setCycleNotice(`Match Cycle #${prev} completed — now playing Cycle #${match.cycleNumber}.`);
      const timer = window.setTimeout(() => setCycleNotice(null), 8_000);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [match.cycleNumber]);

  const remainingBalls = innings?.remainingLegalBalls ?? null;
  const runsRequired = innings?.runsRequired ?? null;

  return (
    <section
      aria-labelledby="scoreboard-title"
      className="kb-card overflow-hidden p-4 sm:p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {match.isSimulated && <StatusPill tone="emerald">Simulated Match</StatusPill>}
            {(isFromCache || status === 'offline') && (
              <StatusPill tone="amber">
                Saved Snapshot
                {snapshotSyncedAt ? ` · ${formatSyncedAt(snapshotSyncedAt)}` : ''}
              </StatusPill>
            )}
            <StatusPill tone="slate">
              T20 · Cycle #{match.cycleNumber}
            </StatusPill>
            {innings && (
              <StatusPill tone="sky">Innings {innings.inningsNumber}</StatusPill>
            )}
            {innings?.isFreeHit && (
              <StatusPill tone="amber">Free Hit</StatusPill>
            )}
          </div>

          <h1
            id="scoreboard-title"
            className="mt-2.5 text-xl font-extrabold tracking-tight text-white sm:text-2xl"
          >
            {match.title}
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            {match.teamA.name} ({match.teamA.code}) vs {match.teamB.name} ({match.teamB.code}) ·
            Seq <span className="font-mono text-slate-300">#{lastAppliedSeq}</span>
          </p>
        </div>

        <div className="shrink-0 sm:hidden">
          <ConnectionBadge status={status} />
        </div>
      </div>

      {innings ? (
        <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-4">
          <div className="kb-card-muted col-span-2 flex flex-col justify-between p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
                {innings.battingTeam} Batting
              </span>
              <span className="text-xs text-slate-400">vs {innings.bowlingTeam}</span>
            </div>

            <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <p className="text-4xl font-extrabold tracking-tight tabular-nums text-white sm:text-5xl">
                {innings.runs}/{innings.wickets}
              </p>
              <p className="text-base font-medium tabular-nums text-slate-300">
                {innings.overs}{' '}
                <span className="text-sm text-slate-400">/ {match.maxOvers}.0 ov</span>
              </p>
            </div>

            {innings.inningsNumber === 2 && innings.target !== null && (
              <p className="mt-2 text-xs font-medium text-sky-300 tabular-nums">
                Target {innings.target}
                {runsRequired !== null && remainingBalls !== null && runsRequired > 0
                  ? ` · Need ${runsRequired} run${runsRequired === 1 ? '' : 's'} off ${remainingBalls} legal ball${remainingBalls === 1 ? '' : 's'}`
                  : runsRequired === 0
                    ? ' · Target achieved'
                    : ''}
              </p>
            )}
          </div>

          <div className="kb-card-muted flex flex-col justify-between p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
              Current RR
            </p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-emerald-300">
              {innings.runRate !== null ? innings.runRate.toFixed(2) : '—'}
            </p>
            <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
              {innings.legalBalls} legal balls bowled
            </p>
          </div>

          <div className="kb-card-muted flex flex-col justify-between p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
              {innings.target !== null ? 'Required RR' : 'Balls Left'}
            </p>
            {innings.target !== null ? (
              <>
                <p className="mt-1 text-2xl font-bold tabular-nums text-sky-300">
                  {innings.requiredRunRate !== null ? innings.requiredRunRate.toFixed(2) : '—'}
                </p>
                <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
                  {remainingBalls !== null ? `${remainingBalls} legal left` : `Target ${innings.target}`}
                </p>
              </>
            ) : (
              <>
                <p className="mt-1 text-2xl font-bold tabular-nums text-slate-100">
                  {remainingBalls !== null ? remainingBalls : '—'}
                </p>
                <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
                  of {match.maxOvers * 6} legal balls
                </p>
              </>
            )}
          </div>
        </div>
      ) : (
        <p className="kb-card-muted mt-4 px-4 py-3 text-sm text-slate-400">
          Waiting for the first innings to begin…
        </p>
      )}

      {match.resultSummary && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-xs font-semibold text-emerald-200"
        >
          {match.resultSummary}
        </p>
      )}

      {cycleNotice && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 rounded-lg border border-sky-500/35 bg-sky-500/10 px-3.5 py-2 text-xs font-medium text-sky-200"
        >
          {cycleNotice}
        </p>
      )}

      {errorMessage && (
        <div
          role="status"
          aria-live="polite"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={onRetry}
            className="kb-focus shrink-0 font-semibold underline hover:text-white"
          >
            Reconnect
          </button>
        </div>
      )}
    </section>
  );
}
