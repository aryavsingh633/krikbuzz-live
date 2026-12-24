import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchInningsSummariesRequest } from '../api/innings-summary';
import type {
  InningsSummaryApiEntry,
  InningsSummaryApiResponse,
  InningsSummaryEntryStatus,
  InningsSummaryStreamEvent,
} from '../types/realtime';
import { RefreshIcon, SparklesIcon } from './Icons';
import {
  Card,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  SectionHeader,
  StatusPill,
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

function statusPillProps(status: InningsSummaryEntryStatus, inningsStatus: 'LIVE' | 'COMPLETED') {
  switch (status) {
    case 'COMPLETED':
      return { tone: 'emerald' as const, label: 'AI-Generated Summary' };
    case 'PROCESSING':
      return { tone: 'amber' as const, label: 'Generating...' };
    case 'UNAVAILABLE':
      return { tone: 'amber' as const, label: 'Quota Pending' };
    case 'FAILED':
      return { tone: 'red' as const, label: 'Unavailable' };
    case 'PENDING':
      return inningsStatus === 'LIVE'
        ? { tone: 'slate' as const, label: 'Innings In Progress' }
        : { tone: 'amber' as const, label: 'Queued' };
  }
}

/**
 * Displays grounded AI-generated innings summaries (exactly 3 validated factual highlights)
 * for the live cycle or any previous historical cycle.
 *
 * - Single shared WebSocket connection via `registerSummaryListener`.
 * - Request generation guard (`reqIdRef`) + `AbortController` prevents stale historical
 *   cycle responses from overwriting newer selections.
 * - Zero uncontrolled polling and full reduced-motion / screen-reader support.
 */
export function InningsSummaryPanel({
  matchId,
  currentCycleNumber,
  currentInningsNumber = null,
  syncVersion,
  registerSummaryListener,
  fetchFn,
}: InningsSummaryPanelProps) {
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

  // Follow newly rolled match cycles automatically unless the user is browsing history.
  useEffect(() => {
    if (followingLatest) {
      setSelectedCycle(currentCycleNumber);
    }
  }, [currentCycleNumber, followingLatest]);

  // Reset ONLY when switching between different match routes (never interrupt historical browsing).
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

  // Load whenever viewed cycle changes, active innings transitions (e.g., 1 -> 2), or WS reconnects.
  useEffect(() => {
    pendingRetryRef.current = 0;
    void loadSummaries(selectedCycle);
    return () => abortRef.current?.abort();
  }, [selectedCycle, syncVersion, currentInningsNumber, loadSummaries]);

  // Bounded self-healing retry (max 6 attempts, 4s -> 8s -> 16s -> 30s) ONLY when a completed
  // innings is still PENDING/PROCESSING — recovers cleanly if a transient WS event was missed
  // without introducing uncontrolled background polling.
  const hasAwaitingCompletedInnings = Boolean(
    data?.summaries.some(
      (e) =>
        e.inningsStatus === 'COMPLETED' &&
        (e.status === 'PENDING' || e.status === 'PROCESSING'),
    ),
  );
  useEffect(() => {
    if (!hasAwaitingCompletedInnings || pendingRetryRef.current >= 6) return;
    const delayMs = Math.min(30_000, 4_000 * 2 ** pendingRetryRef.current);
    const timer = window.setTimeout(() => {
      pendingRetryRef.current += 1;
      void loadSummaries(selectedCycleRef.current);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [hasAwaitingCompletedInnings, data, loadSummaries]);

  // Subscribe to live `innings.summary` frames pushed over the single shared WebSocket.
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
    <Card labelledBy="innings-summary-heading">
      <SectionHeader
        id="innings-summary-heading"
        title="AI Innings Summaries"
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
              className="kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-2.5 py-1.5 text-xs font-medium text-slate-200"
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
              disabled={loading}
              className="kb-focus inline-flex items-center gap-1.5 rounded-lg border border-pitch-700 bg-pitch-850 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-pitch-800 disabled:opacity-50"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
              Refresh
            </button>
          </div>
        }
      />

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
              const pill = statusPillProps(entry.status, entry.inningsStatus);
              const s = entry.summary;
              return (
                <article
                  key={entry.inningsId}
                  className="kb-card-muted flex flex-col gap-3 p-4"
                  aria-label={`Innings ${entry.inningsNumber} summary for Cycle ${data.cycleNumber}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <SparklesIcon className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                      <h3 className="text-sm font-bold text-white">
                        Cycle #{data.cycleNumber} · Innings {entry.inningsNumber}
                      </h3>
                    </div>
                    <StatusPill tone={pill.tone}>{pill.label}</StatusPill>
                  </div>

                  {s ? (
                    <>
                      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-pitch-800 pb-2.5">
                        <div className="text-sm font-semibold text-white">
                          {s.snapshot.battingTeam.code}{' '}
                          <span className="font-mono tabular-nums text-emerald-300">
                            {s.snapshot.totalRuns}/{s.snapshot.wickets}
                          </span>{' '}
                          <span className="text-xs font-normal text-slate-400 tabular-nums">
                            ({s.snapshot.overs}/{s.snapshot.maxOvers}.0 ov
                            {s.snapshot.runRate !== null
                              ? `, RR ${s.snapshot.runRate.toFixed(2)}`
                              : ''}
                            )
                          </span>
                        </div>
                        {s.snapshot.marginText && (
                          <span className="text-xs font-medium text-emerald-200">
                            {s.snapshot.marginText}
                          </span>
                        )}
                      </div>

                      <ol className="space-y-2.5">
                        {s.highlights.map((h, idx) => (
                          <li
                            key={h.factId}
                            className="rounded-lg border border-pitch-800 bg-pitch-900/70 p-3"
                          >
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="text-xs font-bold text-emerald-300">
                                {idx + 1}. {h.title}
                              </span>
                              <span className="text-[10px] uppercase tracking-wider text-slate-500">
                                {h.category.replace('_', ' ')}
                              </span>
                            </div>
                            <p className="mt-1 text-xs leading-relaxed text-slate-200">
                              {h.description}
                            </p>
                            <p className="mt-1.5 font-mono text-[11px] text-slate-400 tabular-nums">
                              Fact: {h.factLine}
                            </p>
                          </li>
                        ))}
                      </ol>

                      <p className="mt-auto text-[11px] text-slate-500">
                        Verified against persisted deliveries · {s.provider}/{s.model} · Ball #{s.terminalSeq}
                      </p>
                    </>
                  ) : entry.inningsStatus === 'LIVE' ? (
                    <p className="text-xs text-slate-400">
                      This innings is still live. An AI summary with three grounded highlights will
                      be queued automatically as soon as it finishes.
                    </p>
                  ) : entry.status === 'UNAVAILABLE' ? (
                    <p className="text-xs text-amber-200/90">
                      Summary temporarily deferred due to AI provider quota limits. It will generate
                      automatically once capacity frees up
                      {entry.errorCode ? ` (${entry.errorCode})` : ''}.
                    </p>
                  ) : entry.status === 'FAILED' ? (
                    <p className="text-xs text-red-200/90">
                      Summary generation could not be completed after {entry.attempts}/
                      {entry.maxAttempts} attempts
                      {entry.errorCode ? ` (${entry.errorCode})` : ''}.
                    </p>
                  ) : (
                    <p className="text-xs text-slate-300 motion-reduce:animate-none">
                      {entry.status === 'PROCESSING'
                        ? 'Generating and validating three grounded highlights from match data...'
                        : 'Summary queued for background AI processing...'}
                    </p>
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
