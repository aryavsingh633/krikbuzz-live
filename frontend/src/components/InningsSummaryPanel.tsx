import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchInningsSummariesRequest } from '../api/innings-summary';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import type {
  InningsSummaryApiEntry,
  InningsSummaryApiResponse,
  InningsSummaryEntryStatus,
  InningsSummaryStreamEvent,
} from '../types/realtime';
import { RefreshIcon, SparklesIcon } from './Icons';
import {
  Badge,
  Card,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  SectionHeader,
} from './ui';

export interface InningsSummaryPanelProps {
  matchId: string;
  currentCycleNumber: number;
  currentInningsNumber?: number | null;
  /** Incremented on WS reconnect to recover summaries missed while disconnected. */
  syncVersion: number;
  /** Registers a listener receiving live `innings.summary` WebSocket events. */
  registerSummaryListener: (
    listener: ((event: InningsSummaryStreamEvent) => void) | null,
  ) => void;
  /** Optional injectable fetch for unit testing. */
  fetchFn?: typeof fetch;
}

/**
 * Merges a live `innings.summary` WS event into the currently viewed summary response.
 * Ignores events belonging to another match or cycle and deduplicates by summary `id`.
 */
export function mergeLiveInningsSummary(
  current: InningsSummaryApiResponse | null,
  event: InningsSummaryStreamEvent,
  matchId: string,
  viewedCycleNumber: number,
): InningsSummaryApiResponse | null {
  if (!current) return current;
  if (event.matchId !== matchId) return current;
  if (event.cycleNumber !== viewedCycleNumber || current.cycleNumber !== viewedCycleNumber) {
    return current;
  }

  const existingIdx = current.summaries.findIndex(
    (e) => e.inningsNumber === event.inningsNumber || e.inningsId === event.summary.inningsId,
  );
  const existing = existingIdx >= 0 ? current.summaries[existingIdx] : undefined;
  if (existing?.summary?.id === event.summary.id) {
    return current;
  }

  const nextEntry: InningsSummaryApiEntry = {
    inningsNumber: event.inningsNumber,
    inningsId: event.summary.inningsId,
    inningsStatus: 'COMPLETED',
    status: 'COMPLETED',
    errorCode: null,
    attempts: existing?.attempts ?? 1,
    maxAttempts: existing?.maxAttempts ?? 3,
    summary: event.summary,
  };

  const nextSummaries = [...current.summaries];
  if (existingIdx >= 0) {
    nextSummaries[existingIdx] = nextEntry;
  } else {
    nextSummaries.push(nextEntry);
    nextSummaries.sort((a, b) => a.inningsNumber - b.inningsNumber);
  }
  return { ...current, summaries: nextSummaries };
}

function isQuotaDeferralCode(errorCode: string | null): boolean {
  return Boolean(errorCode && (errorCode.startsWith('BUDGET_') || errorCode === 'AI_RATE_LIMITED'));
}

function statusBadgeProps(
  status: InningsSummaryEntryStatus,
  inningsStatus: 'LIVE' | 'COMPLETED',
  errorCode: string | null,
) {
  switch (status) {
    case 'COMPLETED':
      return { tone: 'ai' as const, label: 'Summary available' };
    case 'PROCESSING':
      return { tone: 'amber' as const, label: 'Generating innings summary' };
    case 'UNAVAILABLE':
      if (isQuotaDeferralCode(errorCode)) {
        return { tone: 'amber' as const, label: 'Temporarily delayed' };
      }
      return { tone: 'slate' as const, label: 'Not generated' };
    case 'FAILED':
      return { tone: 'red' as const, label: 'Summary unavailable' };
    case 'PENDING':
      return inningsStatus === 'LIVE'
        ? { tone: 'slate' as const, label: 'Innings in progress' }
        : { tone: 'amber' as const, label: 'Summary queued' };
  }
}

/**
 * Grounded AI Innings Summaries (three validated factual highlights per completed innings).
 * - Uses AI purple accent (#A78BFA) cleanly distinguishing verified highlights from raw stats.
 * - Preserves single shared WS subscription, historical cycle isolation, and bounded retry.
 */
export function InningsSummaryPanel({
  matchId,
  currentCycleNumber,
  currentInningsNumber = null,
  syncVersion,
  registerSummaryListener,
  fetchFn,
}: InningsSummaryPanelProps) {
  const isOnline = useOnlineStatus();
  const [selectedCycle, setSelectedCycle] = useState<number>(currentCycleNumber);
  const [followingLatest, setFollowingLatest] = useState(true);
  const [data, setData] = useState<InningsSummaryApiResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pendingRetryRef = useRef(0);
  const selectedCycleRef = useRef(selectedCycle);
  const currentCycleRef = useRef(currentCycleNumber);
  selectedCycleRef.current = selectedCycle;
  currentCycleRef.current = currentCycleNumber;

  useEffect(() => {
    if (followingLatest) {
      setSelectedCycle(currentCycleNumber);
    }
  }, [currentCycleNumber, followingLatest]);

  useEffect(() => {
    reqIdRef.current += 1;
    pendingRetryRef.current = 0;
    abortRef.current?.abort();
    setFollowingLatest(true);
    setSelectedCycle(currentCycleRef.current);
    setData(null);
    setError(null);
  }, [matchId]);

  const cycleOptions = useMemo(() => {
    const start = Math.max(1, currentCycleNumber - 19);
    const list: number[] = [];
    for (let c = currentCycleNumber; c >= start; c -= 1) {
      list.push(c);
    }
    return list;
  }, [currentCycleNumber]);

  const loadSummaries = useCallback(
    async (cycleToLoad: number) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = reqIdRef.current + 1;
      reqIdRef.current = reqId;
      setLoading(true);
      setError(null);
      try {
        const res = await fetchInningsSummariesRequest(
          matchId,
          cycleToLoad,
          fetchFn,
          controller.signal,
        );
        if (controller.signal.aborted || reqId !== reqIdRef.current) return;
        setData(res);
      } catch (err) {
        if (controller.signal.aborted || reqId !== reqIdRef.current) return;
        setData(null);
        setError(err instanceof Error ? err.message : 'Unable to load innings summaries');
      } finally {
        if (!controller.signal.aborted && reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [matchId, fetchFn],
  );

  useEffect(() => {
    if (!isOnline && !fetchFn) return undefined;
    pendingRetryRef.current = 0;
    void loadSummaries(selectedCycle);
    return () => abortRef.current?.abort();
  }, [selectedCycle, syncVersion, currentInningsNumber, isOnline, fetchFn, loadSummaries]);

  const hasAwaitingCompletedInnings = Boolean(
    data?.summaries.some(
      (e) =>
        e.inningsStatus === 'COMPLETED' &&
        (e.status === 'PENDING' || e.status === 'PROCESSING'),
    ),
  );
  useEffect(() => {
    if (!isOnline || !hasAwaitingCompletedInnings || pendingRetryRef.current >= 6) return;
    const delayMs = Math.min(30_000, 4_000 * 2 ** pendingRetryRef.current);
    const timer = window.setTimeout(() => {
      pendingRetryRef.current += 1;
      void loadSummaries(selectedCycleRef.current);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [isOnline, hasAwaitingCompletedInnings, data, loadSummaries]);

  useEffect(() => {
    const listener = (event: InningsSummaryStreamEvent) => {
      setData((prev) =>
        mergeLiveInningsSummary(prev, event, matchId, selectedCycleRef.current),
      );
    };
    registerSummaryListener(listener);
    return () => registerSummaryListener(null);
  }, [matchId, registerSummaryListener]);

  const handleCycleChange = (nextCycle: number) => {
    setFollowingLatest(nextCycle === currentCycleNumber);
    setSelectedCycle(nextCycle);
  };

  return (
    <Card labelledBy="innings-summary-heading" variant="ai">
      <SectionHeader
        id="innings-summary-heading"
        title="AI Innings Insights"
        subtitle={`Cycle #${selectedCycle} · Three database-grounded highlights per completed innings`}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="summary-cycle-select" className="sr-only">
              Select match cycle for innings summaries
            </label>
            <select
              id="summary-cycle-select"
              value={selectedCycle}
              onChange={(e) => handleCycleChange(Number(e.target.value))}
              className="kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-2.5 py-1 text-xs font-medium text-[var(--color-text-primary)]"
            >
              {cycleOptions.map((c) => (
                <option key={c} value={c}>
                  Cycle #{c}{c === currentCycleNumber ? ' (Current)' : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void loadSummaries(selectedCycle)}
              disabled={loading || (!isOnline && !fetchFn)}
              className="kb-focus inline-flex min-h-9 items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
              {!isOnline && !fetchFn ? 'Offline' : 'Refresh'}
            </button>
          </div>
        }
      />

      {!isOnline && !fetchFn && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 rounded-[var(--radius-control)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-3 py-2 text-xs text-[var(--color-status-warning-text)]"
        >
          Offline — innings summaries refresh once you reconnect.
        </p>
      )}

      <div className="mt-4" aria-live="polite">
        {error ? (
          <ErrorBanner message={error} onRetry={() => void loadSummaries(selectedCycle)} />
        ) : loading && !data ? (
          <LoadingBlock label="Loading AI innings summaries" rows={3} />
        ) : !data || data.summaries.length === 0 ? (
          <EmptyState
            title="No innings summaries yet"
            description="Completed innings automatically queue an AI summary with three verified factual highlights."
          />
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {data.summaries.map((entry) => {
              const badge = statusBadgeProps(entry.status, entry.inningsStatus, entry.errorCode);
              const s = entry.summary;
              return (
                <article
                  key={entry.inningsId}
                  className="kb-card-muted flex flex-col gap-3 p-4"
                  aria-label={`Innings ${entry.inningsNumber} summary for Cycle ${data.cycleNumber}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <SparklesIcon
                        className="h-4 w-4 shrink-0 text-[var(--color-accent-ai)]"
                        aria-hidden="true"
                      />
                      <h3 className="font-[var(--font-display)] text-sm font-bold text-[var(--color-text-primary)]">
                        Cycle #{data.cycleNumber} · Innings {entry.inningsNumber}
                      </h3>
                    </div>
                    <Badge tone={badge.tone}>{badge.label}</Badge>
                  </div>

                  {s ? (
                    <>
                      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] pb-2.5">
                        <div className="text-sm font-semibold text-[var(--color-text-primary)]">
                          {s.snapshot.battingTeam.code}{' '}
                          <span className="font-[var(--font-score)] text-xl font-bold tabular-nums text-[var(--color-accent-primary-text)]">
                            {s.snapshot.totalRuns}/{s.snapshot.wickets}
                          </span>{' '}
                          <span className="text-xs font-normal text-[var(--color-text-secondary)] tabular-nums">
                            ({s.snapshot.overs}/{s.snapshot.maxOvers}.0 ov
                            {s.snapshot.runRate !== null
                              ? `, RR ${s.snapshot.runRate.toFixed(2)}`
                              : ''}
                            )
                          </span>
                        </div>
                        {s.snapshot.marginText && (
                          <span className="text-xs font-semibold text-[var(--color-accent-primary-text)]">
                            {s.snapshot.marginText}
                          </span>
                        )}
                      </div>

                      <ol className="space-y-2.5">
                        {s.highlights.map((h, idx) => (
                          <li
                            key={h.factId}
                            className="rounded-[var(--radius-control)] border border-[var(--color-accent-ai)]/25 bg-[var(--color-bg-card)] p-3"
                          >
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="text-xs font-bold text-[#6D28D9]">
                                {idx + 1}. {h.title}
                              </span>
                              <span className="text-[10px] uppercase tracking-wider text-[var(--color-text-secondary)]">
                                {h.category.replace('_', ' ')}
                              </span>
                            </div>
                            <p className="mt-1 text-xs leading-relaxed text-[var(--color-text-primary)]">
                              {h.description}
                            </p>
                            <p className="mt-1.5 font-mono text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                              Fact: {h.factLine}
                            </p>
                          </li>
                        ))}
                      </ol>

                      <p className="mt-auto text-[11px] text-[var(--color-text-secondary)]">
                        Grounded on persisted deliveries · {s.provider}/{s.model} · Ball #
                        {s.terminalSeq}
                      </p>
                    </>
                  ) : entry.inningsStatus === 'LIVE' ? (
                    <p className="text-xs text-[var(--color-text-secondary)]">
                      This innings is still in progress. An AI summary with three grounded
                      highlights will be queued automatically when it completes.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {entry.status === 'UNAVAILABLE' ? (
                        <p className="text-xs text-[var(--color-text-secondary)]">
                          {isQuotaDeferralCode(entry.errorCode)
                            ? `Temporarily delayed due to AI availability. It will retry automatically once capacity frees up (${entry.errorCode}).`
                            : matchId === 'demo-2'
                              ? 'No AI summary was queued — automatic AI summaries are not enabled for this match to preserve shared AI quota.'
                              : 'No AI summary job exists for this historical completed innings.'}
                        </p>
                      ) : entry.status === 'FAILED' ? (
                        <p className="text-xs font-medium text-[#B71C1C]">
                          Summary unavailable after a permanent failure ({entry.attempts}/
                          {entry.maxAttempts} attempts
                          {entry.errorCode ? ` · ${entry.errorCode}` : ''}).
                        </p>
                      ) : (
                        <p className="text-xs text-[var(--color-text-primary)]">
                          {entry.status === 'PROCESSING'
                            ? 'Generating innings summary and validating three grounded highlights…'
                            : 'Summary queued for background AI processing…'}
                        </p>
                      )}

                      {entry.matchStats && (
                        <section
                          aria-label={`Factual match statistics for innings ${entry.inningsNumber}`}
                          className="rounded-[var(--radius-control)] border border-[#DDDDDD] bg-white p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EAEAEA] pb-2">
                            <span className="text-[11px] font-bold uppercase tracking-wide text-[#006B52]">
                              Match Statistics
                            </span>
                            <span className="rounded bg-[#F5F5F5] px-1.5 py-0.5 text-[10px] font-semibold text-[#555555]">
                              Not an AI-generated summary
                            </span>
                          </div>
                          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-2">
                            <p className="text-sm font-bold text-[#222222] tabular-nums">
                              {entry.matchStats.battingTeam.code}{' '}
                              {entry.matchStats.totalRuns}/{entry.matchStats.wickets}{' '}
                              <span className="text-xs font-normal text-[#666666]">
                                ({entry.matchStats.overs}/{entry.matchStats.maxOvers}.0 ov
                                {entry.matchStats.runRate !== null
                                  ? ` · RR ${entry.matchStats.runRate.toFixed(2)}`
                                  : ''}
                                )
                              </span>
                            </p>
                            {entry.matchStats.marginText && (
                              <span className="text-xs font-semibold text-[#1866DB]">
                                {entry.matchStats.marginText}
                              </span>
                            )}
                          </div>
                          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[#555555] tabular-nums">
                            <span>
                              Boundaries: {entry.matchStats.boundaries.fours}×4,{' '}
                              {entry.matchStats.boundaries.sixes}×6
                            </span>
                            <span>
                              Extras: {entry.matchStats.extras.total} (w{' '}
                              {entry.matchStats.extras.wides}, nb{' '}
                              {entry.matchStats.extras.noBalls}, b{' '}
                              {entry.matchStats.extras.byes}, lb{' '}
                              {entry.matchStats.extras.legByes})
                            </span>
                            {entry.matchStats.targetRuns !== null && (
                              <span>Target: {entry.matchStats.targetRuns}</span>
                            )}
                          </div>
                        </section>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </Card>
  );
}
