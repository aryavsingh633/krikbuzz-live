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
import { LogOutIcon, RefreshIcon } from '../components/Icons';
import { PushSubscriptionsCard } from '../components/PushSubscriptionsCard';
import {
  Badge,
  Button,
  Card,
  DataTableContainer,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  SectionHeader,
  StatCard,
} from '../components/ui';
import { useAuth } from '../context/AuthContext';
import { getUserInitials } from '../lib/match-ui';

const PROFILE_MATCH_OPTIONS = [
  { id: 'demo', label: 'IND vs AUS (demo)' },
  { id: 'demo-2', label: 'ENG vs SA (demo-2)' },
] as const;

export function ProfilePage() {
  const { user, token, logout } = useAuth();
  const [selectedMatchId, setSelectedMatchId] = useState<string>('demo');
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
        fetchMyPredictionsRequest(selectedMatchId, token, undefined, controller.signal),
        fetchLeaderboardRequest(selectedMatchId, 'all', undefined, controller.signal),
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
  }, [selectedMatchId, token, user]);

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
              <span
                aria-hidden="true"
                className="flex h-13 w-13 shrink-0 items-center justify-center rounded-full border border-[var(--color-accent-primary)]/40 bg-[var(--color-accent-primary)]/16 font-[var(--font-display)] text-lg font-bold text-[var(--color-accent-primary-text)]"
              >
                {getUserInitials(user.name)}
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="kb-heading-page truncate text-xl">{user.name}</h1>
                  <Badge tone={user.role === 'ADMIN' ? 'sky' : 'emerald'}>{user.role}</Badge>
                </div>
                <p className="mt-0.5 truncate text-sm text-[var(--color-text-secondary)]">
                  {user.email}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={`/matches/${encodeURIComponent(selectedMatchId)}`}
                className="kb-focus inline-flex min-h-10 items-center rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3.5 py-2 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-surface-hover)]"
              >
                Open Match Centre
              </Link>
              <Button variant="danger" size="md" onClick={logout}>
                <LogOutIcon className="h-3.5 w-3.5" />
                <span>Sign out</span>
              </Button>
            </div>
          </div>

          <div
            role="group"
            aria-label="Select match for profile statistics"
            className="mt-4 flex flex-wrap items-center gap-2"
          >
            <span className="text-[11px] font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
              Match Scope:
            </span>
            {PROFILE_MATCH_OPTIONS.map((opt) => {
              const selected = opt.id === selectedMatchId;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setSelectedMatchId(opt.id)}
                  className={
                    selected
                      ? 'kb-focus rounded-[var(--radius-chip)] bg-[#009270] px-2.5 py-1 text-xs font-bold text-white'
                      : 'kb-focus rounded-[var(--radius-chip)] border border-[#CCCCCC] bg-[#F5F5F5] px-2.5 py-1 text-xs font-semibold text-[#222222] hover:bg-[#E8E8E8]'
                  }
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <StatCard label="Leaderboard Rank" value={standing ? `#${standing.rank}` : '—'} />
            <StatCard
              label="Total Points"
              value={standing ? standing.points : hasLoaded ? 0 : '—'}
              accent="primary"
            />
            <StatCard
              label="Exact Hits"
              value={standing ? standing.exactHits : hasLoaded ? 0 : '—'}
            />
            <StatCard
              label="Settled Picks"
              value={standing ? standing.settledPredictions : hasLoaded ? 0 : '—'}
            />
          </div>
        </Card>

        <Card labelledBy="profile-predictions-heading">
          <SectionHeader
            id="profile-predictions-heading"
            title={`Recent Prediction History (${selectedMatchId})`}
            subtitle={`Loaded from GET /api/matches/${selectedMatchId}/predictions/me (up to 10 most recent)`}
            action={
              <Button variant="secondary" size="sm" loading={loading} onClick={() => void loadStats()}>
                <RefreshIcon className="h-3.5 w-3.5" />
                <span>Refresh</span>
              </Button>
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
                description="Head to the selected match centre and pick a run bucket for the upcoming over."
                action={
                  <Link
                    to={`/matches/${encodeURIComponent(selectedMatchId)}?tab=predictions`}
                    className="kb-focus inline-flex min-h-10 items-center rounded-[var(--radius-control)] bg-[var(--color-accent-primary)] px-4 py-2 text-xs font-semibold text-[var(--color-text-on-accent)] hover:bg-[var(--color-accent-primary-hover)]"
                  >
                    Make a Prediction
                  </Link>
                }
              />
            ) : (
              <DataTableContainer>
                <table className="w-full min-w-[480px] text-left text-sm">
                  <caption className="sr-only">Your recent demo match predictions</caption>
                  <thead>
                    <tr className="border-b border-[var(--color-border-subtle)] text-[11px] uppercase tracking-wider text-[var(--color-text-secondary)]">
                      <th scope="col" className="pb-2 pr-3">Cycle / Over</th>
                      <th scope="col" className="pb-2 pr-3">Your Pick</th>
                      <th scope="col" className="pb-2 pr-3">Actual</th>
                      <th scope="col" className="pb-2 pr-3">Status</th>
                      <th scope="col" className="pb-2 text-right">Points</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--color-border-subtle)]/70 tabular-nums">
                    {predictions.predictions.map((p) => (
                      <tr key={p.id}>
                        <td className="py-2.5 pr-3 text-[var(--color-text-primary)]">
                          C#{p.cycleNumber} · Inn {p.innings} · Ov {p.over}
                        </td>
                        <td className="py-2.5 pr-3 font-semibold text-[var(--color-accent-predict-text)]">
                          {p.bucket}
                        </td>
                        <td className="py-2.5 pr-3 text-[var(--color-text-secondary)]">
                          {p.actualBucket ? `${p.actualBucket} (${p.actualRuns ?? 0}r)` : '—'}
                        </td>
                        <td className="py-2.5 pr-3">
                          <Badge
                            tone={
                              p.status === 'SETTLED'
                                ? 'emerald'
                                : p.status === 'VOIDED'
                                  ? 'slate'
                                  : 'amber'
                            }
                          >
                            {p.status}
                          </Badge>
                        </td>
                        <td
                          className={`py-2.5 text-right font-semibold ${
                            p.status === 'SETTLED' && (p.pointsAwarded ?? 0) > 0
                              ? 'text-[var(--color-accent-primary-text)]'
                              : 'text-[var(--color-text-secondary)]'
                          }`}
                        >
                          {formatPointsLabel(p.status, p.pointsAwarded)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </DataTableContainer>
            )}
          </div>
        </Card>

        <PushSubscriptionsCard />
      </div>
    </AppShell>
  );
}
