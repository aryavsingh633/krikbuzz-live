import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  fetchLeaderboardRequest,
  fetchMyPredictionsRequest,
  formatPointsLabel,
  type LeaderboardEntry,
  type MyPredictionsResponse,
} from '../api/predictions';
import { AppShell } from '../components/AppShell';
import { RefreshIcon, UserIcon } from '../components/Icons';
import { PushSubscriptionsCard } from '../components/PushSubscriptionsCard';
import {
  Card,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  SectionHeader,
  StatusPill,
} from '../components/ui';
import { useAuth } from '../context/AuthContext';

export function ProfilePage() {
  const { user, token, logout } = useAuth();
  const [predictions, setPredictions] = useState<MyPredictionsResponse | null>(null);
  const [standing, setStanding] = useState<LeaderboardEntry | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasLoaded, setHasLoaded] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const loadStats = useCallback(async () => {
    if (!token || !user) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const [predRes, lbRes] = await Promise.all([
        fetchMyPredictionsRequest('demo', token, undefined, controller.signal),
        fetchLeaderboardRequest('demo', 'all', undefined, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      setHasLoaded(true);
      setPredictions(predRes);
      setStanding(lbRes.leaderboard.find((e) => e.userId === user.id) ?? null);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Unable to load prediction history');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [token, user]);

  useEffect(() => {
    setHasLoaded(false);
    void loadStats();
    return () => abortRef.current?.abort();
  }, [loadStats]);

  if (!user) return null;

  return (
    <AppShell maxWidth="xl">
      <div className="space-y-6">
        <Card>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-emerald-500/35 bg-emerald-500/15 text-emerald-300">
                <UserIcon className="h-6 w-6" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="truncate text-xl font-bold text-white">{user.name}</h1>
                  <StatusPill tone={user.role === 'ADMIN' ? 'sky' : 'emerald'}>
                    {user.role}
                  </StatusPill>
                </div>
                <p className="mt-0.5 truncate text-sm text-slate-400">{user.email}</p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Link
                to="/matches/demo"
                className="kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:bg-pitch-800"
              >
                Open Match Centre
              </Link>
              <button
                type="button"
                onClick={logout}
                className="kb-focus rounded-lg border border-red-500/40 bg-red-500/10 px-3.5 py-2 text-xs font-semibold text-red-200 hover:bg-red-500/20"
              >
                Sign out
              </button>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="kb-card-muted p-3.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                Leaderboard Rank
              </p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-white">
                {standing ? `#${standing.rank}` : '—'}
              </p>
            </div>
            <div className="kb-card-muted p-3.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                Total Points
              </p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-emerald-300">
                {standing ? standing.points : hasLoaded ? 0 : '—'}
              </p>
            </div>
            <div className="kb-card-muted p-3.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                Exact Hits
              </p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-sky-300">
                {standing ? standing.exactHits : hasLoaded ? 0 : '—'}
              </p>
            </div>
            <div className="kb-card-muted p-3.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                Settled Picks
              </p>
              <p className="mt-1 text-2xl font-bold tabular-nums text-slate-200">
                {standing ? standing.settledPredictions : hasLoaded ? 0 : '—'}
              </p>
            </div>
          </div>
        </Card>

        <Card labelledBy="profile-predictions-heading">
          <SectionHeader
            id="profile-predictions-heading"
            title="Recent Prediction History (Demo Match)"
            subtitle="Loaded from GET /api/matches/demo/predictions/me (up to 10 most recent)"
            action={
              <button
                type="button"
                onClick={() => void loadStats()}
                disabled={loading}
                className="kb-focus inline-flex items-center gap-1.5 rounded-lg border border-pitch-700 bg-pitch-850 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-pitch-800 disabled:opacity-50"
              >
                <RefreshIcon className="h-3.5 w-3.5" />
                Refresh
              </button>
            }
          />

          <div className="mt-4">
            {error ? (
              <ErrorBanner message={error} onRetry={() => void loadStats()} />
            ) : loading && !predictions ? (
              <LoadingBlock label="Loading prediction history" rows={3} />
            ) : !predictions || predictions.predictions.length === 0 ? (
              <EmptyState
                title="No predictions yet"
                description="Head to the demo match centre and pick a run bucket for the upcoming over."
                action={
                  <Link
                    to="/matches/demo"
                    className="kb-focus rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                  >
                    Make a Prediction
                  </Link>
                }
              />
            ) : (
              <div className="kb-scrollbar-subtle overflow-x-auto">
                <table className="w-full min-w-[480px] text-left text-sm">
                  <caption className="sr-only">Your recent demo match predictions</caption>
                  <thead>
                    <tr className="border-b border-pitch-800 text-xs uppercase tracking-wide text-slate-400">
                      <th scope="col" className="pb-2 pr-3">Cycle / Over</th>
                      <th scope="col" className="pb-2 pr-3">Your Pick</th>
                      <th scope="col" className="pb-2 pr-3">Actual</th>
                      <th scope="col" className="pb-2 pr-3">Status</th>
                      <th scope="col" className="pb-2 text-right">Points</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-pitch-800/70">
                    {predictions.predictions.map((p) => (
                      <tr key={p.id}>
                        <td className="py-2.5 pr-3 text-slate-200 tabular-nums">
                          C#{p.cycleNumber} · Inn {p.innings} · Ov {p.over}
                        </td>
                        <td className="py-2.5 pr-3 font-semibold text-white">{p.bucket}</td>
                        <td className="py-2.5 pr-3 text-slate-300 tabular-nums">
                          {p.actualBucket ? `${p.actualBucket} (${p.actualRuns ?? 0}r)` : '—'}
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill
                            tone={
                              p.status === 'SETTLED'
                                ? 'emerald'
                                : p.status === 'VOIDED'
                                  ? 'slate'
                                  : 'amber'
                            }
                          >
                            {p.status}
                          </StatusPill>
                        </td>
                        <td
                          className={`py-2.5 text-right font-semibold tabular-nums ${
                            p.status === 'SETTLED' && (p.pointsAwarded ?? 0) > 0
                              ? 'text-emerald-300'
                              : 'text-slate-400'
                          }`}
                        >
                          {formatPointsLabel(p.status, p.pointsAwarded)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Card>

        <PushSubscriptionsCard />
      </div>
    </AppShell>
  );
}
