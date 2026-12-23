import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  fetchLeaderboardRequest,
  shouldAcceptRequest,
  type LeaderboardResponse,
  type LeaderboardScope,
} from '../api/predictions';
import { useAuth } from '../context/AuthContext';
import { getNextTabIndex } from '../lib/match-ui';

const LEADERBOARD_SCOPES: readonly LeaderboardScope[] = ['all', 'cycle'];

export interface LeaderboardPanelProps {
  matchId: string;
  refreshVersion: number;
}

/**
 * Live leaderboard panel backed by authoritative PostgreSQL aggregations.
 * Refreshes on WS `leaderboard.updated`, reconnect, scope toggle, or explicit user click.
 * Uses request-generation guards so older HTTP responses never overwrite newer standings.
 */
export function LeaderboardPanel({ matchId, refreshVersion }: LeaderboardPanelProps) {
  const { user } = useAuth();
  const [scope, setScope] = useState<LeaderboardScope>('all');
  const [data, setData] = useState<LeaderboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleScopeKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const nextIdx = getNextTabIndex(index, LEADERBOARD_SCOPES.length, event.key);
    if (nextIdx === null) return;
    event.preventDefault();
    setScope(LEADERBOARD_SCOPES[nextIdx]!);
    tabRefs.current[nextIdx]?.focus();
  };

  const loadLeaderboard = useCallback(
    async (targetScope: LeaderboardScope) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = reqIdRef.current + 1;
      reqIdRef.current = reqId;
      setLoading(true);
      setError(null);
      try {
        const res = await fetchLeaderboardRequest(matchId, targetScope, undefined, controller.signal);
        if (shouldAcceptRequest(reqId, reqIdRef.current)) {
          setData(res);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (shouldAcceptRequest(reqId, reqIdRef.current)) {
          setError(err instanceof Error ? err.message : 'Unable to load leaderboard');
        }
      } finally {
        if (shouldAcceptRequest(reqId, reqIdRef.current)) {
          setLoading(false);
        }
      }
    },
    [matchId],
  );

  useEffect(() => {
    void loadLeaderboard(scope);
    return () => {
      abortRef.current?.abort();
    };
  }, [scope, refreshVersion, loadLeaderboard]);

  return (
    <section
      aria-labelledby="leaderboard-heading"
      className="kb-card p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-pitch-800/90 pb-3">
        <div>
          <h2 id="leaderboard-heading" className="text-sm font-semibold tracking-wide text-slate-100">
            Leaderboard
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Live standings updated automatically when overs settle
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div
            role="tablist"
            aria-label="Leaderboard scope"
            className="inline-flex rounded-lg border border-pitch-700 bg-pitch-950 p-0.5 text-xs"
          >
            {LEADERBOARD_SCOPES.map((tabScope, idx) => {
              const selected = scope === tabScope;
              return (
                <button
                  key={tabScope}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setScope(tabScope)}
                  onKeyDown={(e) => handleScopeKeyDown(idx, e)}
                  className={
                    selected
                      ? 'kb-focus rounded-md bg-emerald-500/20 px-2.5 py-1 font-semibold text-emerald-300'
                      : 'kb-focus rounded-md px-2.5 py-1 text-slate-400 hover:text-slate-200'
                  }
                >
                  {tabScope === 'all' ? 'All cycles' : 'Current cycle'}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => void loadLeaderboard(scope)}
            disabled={loading}
            className="kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-pitch-800 disabled:opacity-60"
          >
            Refresh
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="mt-4 text-sm text-red-300">{error}</p>
      ) : loading && !data ? (
        <p className="mt-4 text-sm text-slate-400">Loading standings…</p>
      ) : !data || data.leaderboard.length === 0 ? (
        <p className="mt-4 text-sm text-slate-400">
          No settled predictions yet for this scope. Predict an upcoming over to appear here!
        </p>
      ) : (
        <div className="kb-scrollbar-subtle mt-4 overflow-x-auto">
          <table className="w-full min-w-[420px] text-left text-sm">
            <caption className="sr-only">Fan prediction leaderboard</caption>
            <thead>
              <tr className="border-b border-pitch-800 text-[11px] uppercase tracking-wider text-slate-400">
                <th scope="col" className="pb-2 pr-3">Rank</th>
                <th scope="col" className="pb-2 pr-3">Fan</th>
                <th scope="col" className="pb-2 pr-3 text-right">Pts</th>
                <th scope="col" className="pb-2 pr-3 text-right">Exact</th>
                <th scope="col" className="pb-2 pr-3 text-right">Adjacent</th>
                <th scope="col" className="pb-2 text-right">Settled</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-pitch-800/70">
              {data.leaderboard.map((entry) => {
                const isMe = user?.id === entry.userId;
                return (
                  <tr
                    key={entry.userId}
                    className={
                      isMe
                        ? 'bg-emerald-500/12 text-emerald-100'
                        : 'text-slate-200 hover:bg-pitch-850/50'
                    }
                  >
                    <td className="py-2.5 pr-3 font-mono text-xs tabular-nums">
                      #{entry.rank}
                    </td>
                    <td className="py-2.5 pr-3 font-medium">
                      {entry.name}
                      {isMe && (
                        <span className="ml-1.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                          YOU
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 text-right font-bold tabular-nums text-emerald-300">
                      {entry.points}
                    </td>
                    <td className="py-2.5 pr-3 text-right tabular-nums text-sky-300">
                      {entry.exactHits}
                    </td>
                    <td className="py-2.5 pr-3 text-right tabular-nums text-slate-300">
                      {entry.adjacentHits}
                    </td>
                    <td className="py-2.5 text-right tabular-nums text-slate-400">
                      {entry.settledPredictions}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
