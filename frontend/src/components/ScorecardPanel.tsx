import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { fetchScorecardRequest } from '../api/matches';
import { getNextTabIndex } from '../lib/match-ui';
import type { MatchScorecard } from '../types/realtime';
import { RefreshIcon } from './Icons';
import {
  Card,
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
}

/**
 * Authoritative batting, bowling, extras, and fall-of-wickets scorecard backed by
 * GET /api/matches/:id/scorecard (computed from persisted deliveries via canonical scoring math).
 */
export function ScorecardPanel({ matchId, cycleNumber, active }: ScorecardPanelProps) {
  const [data, setData] = useState<MatchScorecard | null>(null);
  const [selectedInnings, setSelectedInnings] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reqIdRef = useRef(0);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Clear previous match data when navigating between match IDs so stale stats never flash.
  useEffect(() => {
    reqIdRef.current += 1;
    abortRef.current?.abort();
    setData(null);
    setSelectedInnings(null);
    setError(null);
  }, [matchId]);

  const loadScorecard = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = reqIdRef.current + 1;
    reqIdRef.current = reqId;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchScorecardRequest(matchId, undefined, controller.signal);
      if (controller.signal.aborted || reqId !== reqIdRef.current) return;
      setData(res);
      setSelectedInnings((prev) => {
        if (prev !== null && res.innings.some((i) => i.inningsNumber === prev)) {
          return prev;
        }
        return res.innings[res.innings.length - 1]?.inningsNumber ?? null;
      });
    } catch (err) {
      if (controller.signal.aborted || reqId !== reqIdRef.current) return;
      setError(err instanceof Error ? err.message : 'Unable to load scorecard');
    } finally {
      if (!controller.signal.aborted && reqId === reqIdRef.current) setLoading(false);
    }
  }, [matchId]);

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
  }, [active, matchId, cycleNumber, loadScorecard]);

  const activeInn =
    data?.innings.find((i) => i.inningsNumber === selectedInnings) ??
    data?.innings[data.innings.length - 1] ??
    null;

  return (
    <Card labelledBy="scorecard-heading">
      <SectionHeader
        id="scorecard-heading"
        title="Full Match Scorecard"
        subtitle={
          data
            ? `Cycle #${data.cycleNumber} · Authoritative stats from GET /api/matches/${matchId}/scorecard`
            : 'Authoritative batting & bowling figures'
        }
        action={
          <button
            type="button"
            onClick={() => void loadScorecard()}
            disabled={loading}
            className="kb-focus inline-flex items-center gap-1.5 rounded-lg border border-pitch-700 bg-pitch-850 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-pitch-800 disabled:opacity-50"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            Refresh
          </button>
        }
      />

      {error ? (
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
                      ? 'kb-focus rounded-lg border border-emerald-400/60 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-200'
                      : 'kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-3.5 py-2 text-xs font-medium text-slate-300 hover:bg-pitch-800 hover:text-white'
                  }
                >
                  {inn.battingTeam.code} — {inn.runs}/{inn.wickets} ({inn.overs})
                </button>
              );
            })}
          </div>

          {activeInn && (
            <div className="space-y-5">
              <div className="kb-card-muted flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                <div>
                  <span className="font-bold text-white">
                    {activeInn.battingTeam.name} ({activeInn.battingTeam.code})
                  </span>
                  <span className="ml-2 text-slate-400">
                    vs {activeInn.bowlingTeam.name}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone={activeInn.status === 'LIVE' ? 'red' : 'slate'}>
                    {activeInn.status}
                  </StatusPill>
                  <span className="font-mono font-semibold text-slate-200 tabular-nums">
                    {activeInn.runs}/{activeInn.wickets} ({activeInn.overs}/{data.maxOvers}.0 ov)
                  </span>
                </div>
              </div>

              <div>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Batting
                </h3>
                {activeInn.batting.length === 0 ? (
                  <p className="text-xs text-slate-400">No deliveries faced yet in this innings.</p>
                ) : (
                  <div className="kb-scrollbar-subtle overflow-x-auto">
                    <table className="w-full min-w-[540px] text-left text-sm">
                      <caption className="sr-only">
                        Batting scorecard for {activeInn.battingTeam.name}
                      </caption>
                      <thead>
                        <tr className="border-b border-pitch-800 text-[11px] uppercase tracking-wider text-slate-400">
                          <th scope="col" className="pb-2 pr-3">Batter</th>
                          <th scope="col" className="pb-2 pr-3">Dismissal</th>
                          <th scope="col" className="pb-2 pr-3 text-right">R</th>
                          <th scope="col" className="pb-2 pr-3 text-right">B</th>
                          <th scope="col" className="pb-2 pr-3 text-right">4s</th>
                          <th scope="col" className="pb-2 pr-3 text-right">6s</th>
                          <th scope="col" className="pb-2 text-right">SR</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-pitch-800/70">
                        {activeInn.batting.map((b) => (
                          <tr key={b.playerId} className="hover:bg-pitch-850/50">
                            <td className="py-2.5 pr-3 font-medium text-white">
                              {b.name}
                              {!b.isOut && (
                                <span className="ml-1 text-emerald-400" aria-label="not out">
                                  *
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 pr-3 text-xs text-slate-400">{b.dismissal}</td>
                            <td className="py-2.5 pr-3 text-right font-bold tabular-nums text-white">
                              {b.runs}
                            </td>
                            <td className="py-2.5 pr-3 text-right tabular-nums text-slate-300">
                              {b.balls}
                            </td>
                            <td className="py-2.5 pr-3 text-right tabular-nums text-sky-300">
                              {b.fours}
                            </td>
                            <td className="py-2.5 pr-3 text-right tabular-nums text-emerald-300">
                              {b.sixes}
                            </td>
                            <td className="py-2.5 text-right font-mono text-xs tabular-nums text-slate-300">
                              {b.strikeRate !== null ? b.strikeRate.toFixed(1) : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <div className="kb-card-muted mt-3 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                  <span className="text-slate-300">
                    <strong className="text-white">Extras:</strong> {activeInn.extras.total}{' '}
                    <span className="text-slate-400">
                      (w {activeInn.extras.wides}, nb {activeInn.extras.noBalls}, b{' '}
                      {activeInn.extras.byes}, lb {activeInn.extras.legByes})
                    </span>
                  </span>
                  <span className="font-mono font-semibold text-white tabular-nums">
                    Total {activeInn.runs}/{activeInn.wickets} ({activeInn.overs} ov, CRR{' '}
                    {activeInn.runRate !== null ? activeInn.runRate.toFixed(2) : '—'})
                  </span>
                </div>
              </div>

              <div>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Bowling
                </h3>
                {activeInn.bowling.length === 0 ? (
                  <p className="text-xs text-slate-400">No overs bowled yet in this innings.</p>
                ) : (
                  <div className="kb-scrollbar-subtle overflow-x-auto">
                    <table className="w-full min-w-[440px] text-left text-sm">
                      <caption className="sr-only">
                        Bowling scorecard for {activeInn.bowlingTeam.name}
                      </caption>
                      <thead>
                        <tr className="border-b border-pitch-800 text-[11px] uppercase tracking-wider text-slate-400">
                          <th scope="col" className="pb-2 pr-3">Bowler</th>
                          <th scope="col" className="pb-2 pr-3 text-right">O</th>
                          <th scope="col" className="pb-2 pr-3 text-right">M</th>
                          <th scope="col" className="pb-2 pr-3 text-right">R</th>
                          <th scope="col" className="pb-2 pr-3 text-right">W</th>
                          <th scope="col" className="pb-2 text-right">Econ</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-pitch-800/70">
                        {activeInn.bowling.map((bw) => (
                          <tr key={bw.playerId} className="hover:bg-pitch-850/50">
                            <td className="py-2.5 pr-3 font-medium text-white">{bw.name}</td>
                            <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums text-slate-300">
                              {bw.overs}
                            </td>
                            <td className="py-2.5 pr-3 text-right tabular-nums text-slate-400">
                              {bw.maidens}
                            </td>
                            <td className="py-2.5 pr-3 text-right tabular-nums text-slate-200">
                              {bw.runsConceded}
                            </td>
                            <td className="py-2.5 pr-3 text-right font-bold tabular-nums text-red-300">
                              {bw.wickets}
                            </td>
                            <td className="py-2.5 text-right font-mono text-xs tabular-nums text-slate-300">
                              {bw.economy !== null ? bw.economy.toFixed(2) : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {activeInn.fallOfWickets.length > 0 && (
                <div>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Fall of Wickets
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {activeInn.fallOfWickets.map((fow) => (
                      <span
                        key={`${fow.wicketNumber}-${fow.overs}`}
                        className="rounded-lg border border-red-500/25 bg-red-500/8 px-2.5 py-1.5 text-xs text-slate-200 tabular-nums"
                      >
                        <strong className="text-red-300">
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
