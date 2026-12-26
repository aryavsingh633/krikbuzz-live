import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { fetchScorecardWithMetaRequest, MatchApiError, type SnapshotCacheSource } from '../api/matches';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getNextTabIndex } from '../lib/match-ui';
import { formatSyncedAt, isNewerOrEqualScorecard } from '../lib/pwa';
import type { ConnectionStatus, MatchAnalyticsDto, MatchScorecard } from '../types/realtime';
import { RefreshIcon } from './Icons';
import {
  Badge,
  Card,
  DataTableContainer,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  SectionHeader,
  StatusPill,
} from './ui';

export interface ScorecardPanelProps {
  matchId: string;
  cycleNumber: number;
  /** Fetch only when the Scorecard tab is active so inactive tabs create zero extra API load. */
  active: boolean;
  /** Stream connection status so reconnecting refreshes the authoritative scorecard cleanly. */
  wsStatus?: ConnectionStatus;
  /** Latest applied delivery sequence from the single WebSocket stream for live scorecard updates. */
  lastAppliedSeq?: number;
  /** Optional shared analytics snapshot enriching active striker/bowler, extras & did-not-bat. */
  analytics?: MatchAnalyticsDto | null;
}

const LIVE_SCORECARD_DEBOUNCE_MS = 250;

/**
 * Authoritative batting, bowling, extras, and fall-of-wickets scorecard backed by
 * GET /api/matches/:id/scorecard (computed from persisted deliveries via canonical scoring math).
 * Supports offline read-only viewing from Service Worker Cache Storage with explicit sync metadata.
 */
export function ScorecardPanel({
  matchId,
  cycleNumber,
  active,
  wsStatus,
  lastAppliedSeq = 0,
  analytics = null,
}: ScorecardPanelProps) {
  const isOnline = useOnlineStatus();
  const [data, setData] = useState<MatchScorecard | null>(null);
  const [cacheSource, setCacheSource] = useState<SnapshotCacheSource>('network');
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [offlineMiss, setOfflineMiss] = useState(false);
  const [selectedInnings, setSelectedInnings] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reqIdRef = useRef(0);
  const dataRef = useRef<MatchScorecard | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  dataRef.current = data;

  // Clear previous match data when navigating between match IDs so stale stats never flash.
  useEffect(() => {
    reqIdRef.current += 1;
    abortRef.current?.abort();
    setData(null);
    dataRef.current = null;
    setCacheSource('network');
    setSyncedAt(null);
    setOfflineMiss(false);
    setSelectedInnings(null);
    setError(null);
  }, [matchId]);

  const loadScorecard = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = reqIdRef.current + 1;
    reqIdRef.current = reqId;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    setOfflineMiss(false);
    try {
      const { scorecard: res, syncedAt: nextSyncedAt, source } = await fetchScorecardWithMetaRequest(
        matchId,
        undefined,
        controller.signal,
      );
      if (controller.signal.aborted || reqId !== reqIdRef.current) return;
      // Do not regress UI with an older snapshot (e.g. delayed network or stale cache).
      if (!isNewerOrEqualScorecard(dataRef.current, res)) {
        return;
      }
      const prevCycle = dataRef.current?.cycleNumber ?? null;
      dataRef.current = res;
      setData(res);
      setError(null);
      setCacheSource(source);
      setSyncedAt(nextSyncedAt ?? new Date().toISOString());
      setSelectedInnings((prev) => {
        if (prevCycle === res.cycleNumber && prev !== null && res.innings.some((i) => i.inningsNumber === prev)) {
          return prev;
        }
        return res.innings[res.innings.length - 1]?.inningsNumber ?? null;
      });
    } catch (err) {
      if (controller.signal.aborted || reqId !== reqIdRef.current) return;
      if (
        !isOnline ||
        (err instanceof MatchApiError && err.code === 'OFFLINE_NO_CACHE')
      ) {
        if (!dataRef.current) {
          setOfflineMiss(true);
          return;
        }
        setCacheSource('cache');
        return;
      }
      // Keep already-displayed authoritative data visible during transient background refresh blips.
      if (!silent || !dataRef.current) {
        setError(err instanceof Error ? err.message : 'Unable to load scorecard');
      }
    } finally {
      if (!silent && !controller.signal.aborted && reqId === reqIdRef.current) setLoading(false);
    }
  }, [matchId, isOnline]);

  const handleInningsKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const count = data?.innings.length ?? 0;
    const nextIdx = getNextTabIndex(index, count, event.key);
    if (nextIdx === null || !data) return;
    event.preventDefault();
    setSelectedInnings(data.innings[nextIdx]!.inningsNumber);
    tabRefs.current[nextIdx]?.focus();
  };

  useEffect(() => {
    if (!active) return;
    void loadScorecard();
    return () => abortRef.current?.abort();
  }, [active, matchId, cycleNumber, isOnline, wsStatus, loadScorecard]);

  // Coalesce live delivery updates while Scorecard is open so batting/bowling/extras/FOW
  // update automatically without manual refresh or request storms during replay bursts.
  useEffect(() => {
    if (!active || !isOnline || wsStatus !== 'live' || lastAppliedSeq <= 0) return undefined;
    const loaded = dataRef.current;
    if (loaded && loaded.cycleNumber === cycleNumber && lastAppliedSeq <= loaded.lastSeq) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      void loadScorecard({ silent: true });
    }, LIVE_SCORECARD_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [active, isOnline, wsStatus, cycleNumber, lastAppliedSeq, loadScorecard]);

  const showingSaved = Boolean(data) && (!isOnline || cacheSource === 'cache');

  const activeInn =
    data?.innings.find((i) => i.inningsNumber === selectedInnings) ??
    data?.innings[data.innings.length - 1] ??
    null;

  const matchedAnalyticsInn =
    data &&
    activeInn &&
    analytics &&
    analytics.matchId === matchId &&
    analytics.cycleNumber === data.cycleNumber
      ? (analytics.innings.find((i) => i.inningsNumber === activeInn.inningsNumber) ?? null)
      : null;

  const bowlerExtrasMap = new Map(
    (matchedAnalyticsInn?.bowlerExtras ?? []).map((e) => [e.playerId, e]),
  );

  // Prefer authoritative active context directly from the fresh scorecard snapshot so strike
  // rotation, wickets, and bowler changes never lag behind the throttled Stats analytics snapshot.
  const activeStrikerId = activeInn
    ? 'strikerId' in activeInn
      ? activeInn.strikerId ?? null
      : (matchedAnalyticsInn?.activeContext.strikerId ?? null)
    : null;
  const activeNonStrikerId = activeInn
    ? 'nonStrikerId' in activeInn
      ? activeInn.nonStrikerId ?? null
      : (matchedAnalyticsInn?.activeContext.nonStrikerId ?? null)
    : null;
  const activeCurrentBowlerId = activeInn
    ? 'currentBowlerId' in activeInn
      ? activeInn.currentBowlerId ?? null
      : (matchedAnalyticsInn?.activeContext.currentBowlerId ?? null)
    : null;

  return (
    <Card labelledBy="scorecard-heading">
      <SectionHeader
        id="scorecard-heading"
        title="Full Match Scorecard"
        subtitle={
          data
            ? `Cycle #${data.cycleNumber} · Seq #${data.lastSeq}${syncedAt ? ` · Updated ${formatSyncedAt(syncedAt)}` : ''}`
            : 'Authoritative batting & bowling figures'
        }
        action={
          <button
            type="button"
            onClick={() => void loadScorecard()}
            disabled={loading || !isOnline}
            className="kb-focus inline-flex items-center gap-1.5 rounded-[var(--radius-control)] border border-[#DDDDDD] bg-[#F5F5F5] px-2.5 py-1.5 text-xs font-semibold text-[#222222] transition hover:bg-[#E8E8E8] disabled:opacity-50"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            {isOnline ? 'Refresh' : 'Offline'}
          </button>
        }
      />

      {showingSaved && data && (
        <div
          role="status"
          aria-live="polite"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[#D97706]/45 bg-[#FEF3C7] px-3 py-2 text-xs text-[#92400E]"
        >
          <div>
            <strong className="font-bold text-[#78350F]">
              {!isOnline ? 'Offline Mode — Saved Scorecard' : 'Showing Cached Scorecard'}
            </strong>
            <span className="ml-2 text-[#92400E] tabular-nums">
              Cycle #{data.cycleNumber} · Seq #{data.lastSeq} · Saved {formatSyncedAt(syncedAt)}
            </span>
          </div>
          {!isOnline && (
            <span className="text-[11px] text-[#92400E]">
              Read-only until connection returns
            </span>
          )}
        </div>
      )}

      {offlineMiss && !data ? (
        <div className="mt-4">
          <EmptyState
            title="No saved scorecard available offline"
            description="Reconnect to the internet and open this match scorecard once to save it for offline viewing."
          />
        </div>
      ) : error ? (
        <div className="mt-4">
          <ErrorBanner message={error} onRetry={() => void loadScorecard()} />
        </div>
      ) : loading && !data ? (
        <div className="mt-4">
          <LoadingBlock label="Loading match scorecard" rows={5} />
        </div>
      ) : !data || data.innings.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No innings recorded yet"
            description="Batting and bowling statistics will populate once deliveries are persisted."
          />
        </div>
      ) : (
        <div className="mt-4 space-y-5">
          <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Innings selector">
            {data.innings.map((inn, idx) => {
              const selected = activeInn?.inningsNumber === inn.inningsNumber;
              return (
                <button
                  key={inn.inningsNumber}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setSelectedInnings(inn.inningsNumber)}
                  onKeyDown={(e) => handleInningsKeyDown(idx, e)}
                  className={
                    selected
                      ? 'kb-focus rounded-[var(--radius-control)] border border-[#009270] bg-[#009270] px-3 py-1.5 text-xs font-bold text-white'
                      : 'kb-focus rounded-[var(--radius-control)] border border-[#DDDDDD] bg-[#F5F5F5] px-3 py-1.5 text-xs font-semibold text-[#444444] hover:bg-[#EAEAEA] hover:text-[#222222]'
                  }
                >
                  {inn.battingTeam.code} — {inn.runs}/{inn.wickets} ({inn.overs})
                </button>
              );
            })}
          </div>

          {activeInn && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] bg-[#4A4A4A] px-3.5 py-2 text-xs text-white">
                <div>
                  <span className="font-bold text-white">
                    {activeInn.battingTeam.name} ({activeInn.battingTeam.code})
                  </span>
                  <span className="ml-2 text-white/80">
                    vs {activeInn.bowlingTeam.name}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone={activeInn.status === 'LIVE' ? 'red' : 'slate'}>
                    {activeInn.status}
                  </StatusPill>
                  <span className="font-bold text-white tabular-nums">
                    {activeInn.runs}/{activeInn.wickets} ({activeInn.overs}/{data.maxOvers}.0 ov)
                  </span>
                </div>
              </div>

              <div>
                <h3 className="mb-1.5 rounded-t-[var(--radius-control)] bg-[#ECECEC] px-3 py-1.5 text-[11px] font-bold uppercase tracking-wide text-[#333333]">
                  Batting
                </h3>
                {activeInn.batting.length === 0 ? (
                  <p className="text-xs text-[var(--color-text-secondary)]">No deliveries faced yet in this innings.</p>
                ) : (
                  <DataTableContainer>
                    <table className="w-full min-w-[540px] text-left text-sm">
                      <caption className="sr-only">
                        Batting scorecard for {activeInn.battingTeam.name}
                      </caption>
                      <thead>
                        <tr className="border-b border-[var(--color-border-subtle)] text-[11px] uppercase tracking-wider text-[var(--color-text-secondary)]">
                          <th scope="col" className="pb-2 pr-3">Batter</th>
                          <th scope="col" className="pb-2 pr-3">Dismissal</th>
                          <th scope="col" className="pb-2 pr-3 text-right">R</th>
                          <th scope="col" className="pb-2 pr-3 text-right">B</th>
                          <th scope="col" className="pb-2 pr-3 text-right">4s</th>
                          <th scope="col" className="pb-2 pr-3 text-right">6s</th>
                          <th scope="col" className="pb-2 text-right">SR</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--color-border-subtle)]/70">
                        {activeInn.batting.map((b) => {
                          const isStriker =
                            activeInn.status === 'LIVE' &&
                            !b.isOut &&
                            activeStrikerId === b.playerId;
                          const isNonStriker =
                            activeInn.status === 'LIVE' &&
                            !b.isOut &&
                            activeNonStrikerId === b.playerId;
                          return (
                            <tr
                              key={b.playerId}
                              className={
                                isStriker
                                  ? 'bg-[#E6F4F1]'
                                  : isNonStriker
                                    ? 'bg-[#F2F9F7]'
                                    : 'even:bg-[#FAFAFA] hover:bg-[#F5F5F5]'
                              }
                            >
                              <td className="py-2.5 pr-3 font-medium text-[var(--color-text-primary)]">
                                <span>{b.name}</span>
                                {!b.isOut && (
                                  <span
                                    className="ml-1 text-[var(--color-accent-primary)]"
                                    aria-label="not out"
                                  >
                                    *
                                  </span>
                                )}
                                {isStriker && (
                                  <Badge tone="emerald" className="ml-2">
                                    Striker
                                  </Badge>
                                )}
                                {!isStriker && isNonStriker && (
                                  <Badge tone="slate" className="ml-2">
                                    Non-striker
                                  </Badge>
                                )}
                              </td>
                              <td className="py-2.5 pr-3 text-xs text-[var(--color-text-secondary)]">
                                {b.dismissal}
                              </td>
                              <td className="py-2 pr-3 text-right font-bold tabular-nums text-[#222222]">
                                {b.runs}
                              </td>
                              <td className="py-2 pr-3 text-right tabular-nums text-[#555555]">
                                {b.balls}
                              </td>
                              <td className="py-2 pr-3 text-right font-semibold tabular-nums text-[#006B52]">
                                {b.fours}
                              </td>
                              <td className="py-2 pr-3 text-right font-semibold tabular-nums text-[#6D28D9]">
                                {b.sixes}
                              </td>
                              <td className="py-2 text-right text-xs tabular-nums text-[#555555]">
                                {b.strikeRate !== null ? b.strikeRate.toFixed(1) : '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </DataTableContainer>
                )}

                {matchedAnalyticsInn && matchedAnalyticsInn.didNotBat.length > 0 && (
                  <p className="mt-2.5 text-xs text-[var(--color-text-secondary)]">
                    <strong className="font-semibold text-[var(--color-text-primary)]">
                      Yet to bat:
                    </strong>{' '}
                    {matchedAnalyticsInn.didNotBat.map((p) => p.name).join(', ')}
                  </p>
                )}

                <div className="kb-card-muted mt-2 flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                  <span className="text-[#444444]">
                    <strong className="text-[#222222]">Extras:</strong> {activeInn.extras.total}{' '}
                    <span className="text-[#666666]">
                      (w {activeInn.extras.wides}, nb {activeInn.extras.noBalls}, b{' '}
                      {activeInn.extras.byes}, lb {activeInn.extras.legByes})
                    </span>
                  </span>
                  <span className="font-bold text-[#222222] tabular-nums">
                    Total {activeInn.runs}/{activeInn.wickets} ({activeInn.overs} ov, CRR{' '}
                    {activeInn.runRate !== null ? activeInn.runRate.toFixed(2) : '—'})
                  </span>
                </div>
              </div>

              <div>
                <h3 className="mb-1.5 rounded-t-[var(--radius-control)] bg-[#ECECEC] px-3 py-1.5 text-[11px] font-bold uppercase tracking-wide text-[#333333]">
                  Bowling
                </h3>
                {activeInn.bowling.length === 0 ? (
                  <p className="text-xs text-[var(--color-text-secondary)]">No overs bowled yet in this innings.</p>
                ) : (
                  <DataTableContainer>
                    <table className="w-full min-w-[480px] text-left text-sm">
                      <caption className="sr-only">
                        Bowling scorecard for {activeInn.bowlingTeam.name}
                      </caption>
                      <thead>
                        <tr className="border-b border-[var(--color-border-subtle)] text-[11px] uppercase tracking-wider text-[var(--color-text-secondary)]">
                          <th scope="col" className="pb-2 pr-3">Bowler</th>
                          <th scope="col" className="pb-2 pr-3 text-right">O</th>
                          <th scope="col" className="pb-2 pr-3 text-right">M</th>
                          <th scope="col" className="pb-2 pr-3 text-right">R</th>
                          <th scope="col" className="pb-2 pr-3 text-right">W</th>
                          <th scope="col" className="pb-2 pr-3 text-right">Econ</th>
                          {matchedAnalyticsInn && (
                            <th scope="col" className="pb-2 text-right">W/NB</th>
                          )}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--color-border-subtle)]/70">
                        {activeInn.bowling.map((bw) => {
                          const isCurrentBowler =
                            activeInn.status === 'LIVE' &&
                            activeCurrentBowlerId === bw.playerId;
                          const ext = bowlerExtrasMap.get(bw.playerId);
                          return (
                            <tr
                              key={bw.playerId}
                              className={
                                isCurrentBowler
                                  ? 'bg-[#E6F4F1]'
                                  : 'even:bg-[#FAFAFA] hover:bg-[#F5F5F5]'
                              }
                            >
                              <td className="py-2.5 pr-3 font-medium text-[var(--color-text-primary)]">
                                <span>{bw.name}</span>
                                {isCurrentBowler && (
                                  <Badge tone="emerald" className="ml-2">
                                    Bowling
                                  </Badge>
                                )}
                              </td>
                              <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
                                {bw.overs}
                              </td>
                              <td className="py-2.5 pr-3 text-right tabular-nums text-[var(--color-text-secondary)]">
                                {bw.maidens}
                              </td>
                              <td className="py-2.5 pr-3 text-right tabular-nums text-[var(--color-text-primary)]">
                                {bw.runsConceded}
                              </td>
                              <td className="py-2 pr-3 text-right font-bold tabular-nums text-[#B71C1C]">
                                {bw.wickets}
                              </td>
                              <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
                                {bw.economy !== null ? bw.economy.toFixed(2) : '—'}
                              </td>
                              {matchedAnalyticsInn && (
                                <td className="py-2.5 text-right font-mono text-[11px] tabular-nums text-[var(--color-text-secondary)]">
                                  {ext ? `${ext.wides}/${ext.noBalls}` : '0/0'}
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </DataTableContainer>
                )}
              </div>

              {activeInn.fallOfWickets.length > 0 && (
                <div>
                  <h3 className="mb-1.5 rounded-t-[var(--radius-control)] bg-[#ECECEC] px-3 py-1.5 text-[11px] font-bold uppercase tracking-wide text-[#333333]">
                    Fall of Wickets
                  </h3>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {activeInn.fallOfWickets.map((fow) => (
                      <span
                        key={`${fow.wicketNumber}-${fow.overs}`}
                        className="rounded-[var(--radius-chip)] border border-[#D32F2F]/30 bg-[#FDECEC] px-2.5 py-1 text-xs text-[#222222] tabular-nums"
                      >
                        <strong className="text-[#B71C1C]">
                          {fow.wicketNumber}-{fow.scoreRuns}
                        </strong>{' '}
                        ({fow.batterName}, {fow.overs} ov)
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
