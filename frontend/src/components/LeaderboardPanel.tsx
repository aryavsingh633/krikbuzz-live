import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchLeaderboardRequest,
  shouldAcceptRequest,
  type LeaderboardResponse,
  type LeaderboardScope,
} from '../api/predictions';
import { useAuth } from '../context/AuthContext';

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
        const res = await fetchLeaderboardRequest(matchId, targetScope, fetch, controller.signal);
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
      className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="leaderboard-heading" className="text-sm font-semibold text-slate-200">
          Leaderboard
        </h2>
        <div className="flex items-center gap-2">
          <div role="tablist" aria-label="Leaderboard scope" className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-xs">
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'all'}
              onClick={() => setScope('all')}
              className={
                scope === 'all'
                  ? 'rounded-md bg-slate-700 px-2.5 py-1 font-medium text-white'
                  : 'rounded-md px-2.5 py-1 text-slate-400 hover:text-slate-200'
              }
            >
              All cycles
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'cycle'}
              onClick={() => setScope('cycle')}
              className={
                scope === 'cycle'
                  ? 'rounded-md bg-slate-700 px-2.5 py-1 font-medium text-white'
                  : 'rounded-md px-2.5 py-1 text-slate-400 hover:text-slate-200'
              }
            >
              Current cycle
            </button>
          </div>
          <button
            type="button"
            onClick={() => void loadLeaderboard(scope)}
            disabled={loading}
            className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-emerald-400 disabled:opacity-60"
          >
            Refresh
          </button>
        </div>
      </div>

      {error ? (
        <p className="mt-4 text-sm text-rose-300">{error}</p>
      ) : loading && !data ? (
        <p className="mt-4 text-sm text-slate-400">Loading standings…</p>
      ) : !data || data.leaderboard.length === 0 ? (
        <p className="mt-4 text-sm text-slate-400">
          No settled predictions yet for this scope. Predict an upcoming over to appear here!
        </p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[360px] text-left text-sm">
            <caption className="sr-only">Fan prediction leaderboard</caption>
            <thead>
              <tr className="border-b border-slate-800 text-xs uppercase tracking-wide text-slate-400">
                <th scope="col" className="pb-2 pr-3">Rank</th>
                <th scope="col" className="pb-2 pr-3">Fan</th>
                <th scope="col" className="pb-2 pr-3 text-right">Pts</th>
                <th scope="col" className="pb-2 pr-3 text-right">Exact</th>
                <th scope="col" className="pb-2 text-right">Settled</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {data.leaderboard.map((entry) => {
                const isMe = user?.id === entry.userId;
                return (
                  <tr
                    key={entry.userId}
                    className={isMe ? 'bg-emerald-500/10 text-emerald-200' : 'text-slate-200'}
                  >
                    <td className="py-2 pr-3 font-mono text-xs">{entry.rank}</td>
                    <td className="py-2 pr-3 font-medium">
                      {entry.name}
                      {isMe && <span className="ml-1.5 text-xs text-emerald-300">(you)</span>}
                    </td>
                    <td className="py-2 pr-3 text-right font-bold tabular-nums">{entry.points}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-300">
                      {entry.exactHits}
                    </td>
                    <td className="py-2 text-right tabular-nums text-slate-400">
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
