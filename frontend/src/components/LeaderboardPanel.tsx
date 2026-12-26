import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  fetchLeaderboardRequest,
  shouldAcceptRequest,
  type LeaderboardEntry,
  type LeaderboardResponse,
  type LeaderboardScope,
} from '../api/predictions';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getNextTabIndex, getUserInitials } from '../lib/match-ui';
import { canRenderDistinctPodium, computeLeaderboardAccuracy } from '../lib/prediction-ui';
import { detectChangedLeaderboardUsers } from '../lib/motion';
import { RefreshIcon, TrophyIcon } from './Icons';
import {
  Badge,
  Button,
  DataTableContainer,
  EmptyState,
  ErrorBanner,
  SkeletonTable,
} from './ui';

const LEADERBOARD_SCOPES: readonly LeaderboardScope[] = ['all', 'cycle'];

export interface LeaderboardPanelProps {
  matchId: string;
  refreshVersion: number;
}

const PODIUM_STYLES: Record<number, { border: string; badge: string; label: string }> = {
  1: {
    border: 'border-[#D97706]/50 bg-[#FEF3C7]/60',
    badge: 'bg-[#D97706] text-white',
    label: '1st',
  },
  2: {
    border: 'border-[#BDBDBD] bg-[#F5F5F5]',
    badge: 'bg-[#757575] text-white',
    label: '2nd',
  },
  3: {
    border: 'border-[#D97706]/50 bg-[#D97706]/10',
    badge: 'bg-[#D97706] text-white',
    label: '3rd',
  },
};

function PodiumCard({
  entry,
  isMe,
  highlightOrder,
}: {
  entry: LeaderboardEntry;
  isMe: boolean;
  highlightOrder?: string;
}) {
  const style = PODIUM_STYLES[entry.rank] ?? {
    border: 'border-[var(--color-border-default)] bg-[var(--color-bg-base)]',
    badge: 'bg-[var(--color-bg-surface)] text-[var(--color-text-primary)]',
    label: `#${entry.rank}`,
  };
  const initials = getUserInitials(entry.name);
  const accuracy = computeLeaderboardAccuracy(entry);

  return (
    <div
      className={`flex flex-col items-center rounded-[var(--radius-card)] border p-4 text-center ${style.border} ${highlightOrder ?? ''}`}
    >
      <span
        className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-bold tracking-wide ${style.badge}`}
      >
        #{entry.rank} {entry.rank <= 3 ? `· ${style.label}` : ''}
      </span>
      <span
        aria-hidden="true"
        className="mt-2.5 inline-flex h-11 w-11 items-center justify-center rounded-full bg-[var(--color-bg-surface)] font-[var(--font-display)] text-sm font-bold text-[var(--color-text-primary)] ring-1 ring-[var(--color-border-strong)]"
      >
        {initials}
      </span>
      <p className="mt-2 max-w-full truncate text-sm font-semibold text-[var(--color-text-primary)]">
        {entry.name}
      </p>
      {isMe && (
        <Badge tone="emerald" className="mt-1">
          You
        </Badge>
      )}
      <p className="mt-2 font-[var(--font-score)] text-3xl font-bold leading-none text-[var(--color-accent-primary-text)] tabular-nums">
        {entry.points}
        <span className="ml-1 font-[var(--font-sans)] text-xs font-medium text-[var(--color-text-secondary)]">
          pts
        </span>
      </p>
      <p className="mt-1 text-[11px] text-[var(--color-text-secondary)] tabular-nums">
        {entry.exactHits} exact · {entry.settledPredictions} settled
        {accuracy !== null ? ` · ${accuracy}%` : ''}
      </p>
    </div>
  );
}

/**
 * Competitive live leaderboard backed by PostgreSQL aggregations.
 * - Preserves authoritative server ranks and tie semantics (never derives ranks from array indexes).
 * - Renders a classic 1-2-3 podium ONLY when top ranks are strictly distinct (no disguised ties);
 *   otherwise renders an honest tied top-ranked grid.
 * - Keeps scope switching safe via request-generation guards and preserves scroll on WS updates.
 */
export function LeaderboardPanel({ matchId, refreshVersion }: LeaderboardPanelProps) {
  const { user, isAuthenticated } = useAuth();
  const isOnline = useOnlineStatus();
  const [scope, setScope] = useState<LeaderboardScope>('all');
  const [data, setData] = useState<LeaderboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [changedUserIds, setChangedUserIds] = useState<ReadonlySet<string>>(new Set());

  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dataScopeRef = useRef<LeaderboardScope | null>(null);
  const prevPointsRef = useRef<Map<string, number> | null>(null);
  const bumpTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (bumpTimerRef.current !== null) window.clearTimeout(bumpTimerRef.current);
    };
  }, []);

  const handleScopeKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const nextIdx = getNextTabIndex(index, LEADERBOARD_SCOPES.length, event.key);
    if (nextIdx === null) return;
    event.preventDefault();
    setScope(LEADERBOARD_SCOPES[nextIdx]!);
    tabRefs.current[nextIdx]?.focus();
  };

  const loadLeaderboard = useCallback(
    async (targetScope: LeaderboardScope) => {
      if (!isOnline) {
        setLoading(false);
        return;
      }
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
          const sameScope = dataScopeRef.current === targetScope;
          const changed = sameScope
            ? detectChangedLeaderboardUsers(prevPointsRef.current, res.leaderboard)
            : new Set<string>();
          prevPointsRef.current = new Map(res.leaderboard.map((e) => [e.userId, e.points]));
          dataScopeRef.current = targetScope;
          setData(res);
          if (changed.size > 0) {
            setChangedUserIds(changed);
            if (bumpTimerRef.current !== null) window.clearTimeout(bumpTimerRef.current);
            bumpTimerRef.current = window.setTimeout(() => setChangedUserIds(new Set()), 1_200);
          }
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
    [matchId, isOnline],
  );

  useEffect(() => {
    // Clear stale standings when switching scopes so previous scope rows never flash under new tab.
    if (dataScopeRef.current !== null && dataScopeRef.current !== scope) {
      setData(null);
    }
    void loadLeaderboard(scope);
    return () => {
      abortRef.current?.abort();
    };
  }, [scope, refreshVersion, loadLeaderboard]);

  const entries = data?.leaderboard ?? [];
  const topThree = entries.slice(0, 3);
  const distinctPodium = canRenderDistinctPodium(entries);
  const myEntry = isAuthenticated && user ? entries.find((e) => e.userId === user.id) ?? null : null;
  const scopeLabel =
    scope === 'all'
      ? 'All-time match cycles'
      : data?.cycleNumber
        ? `Current Cycle #${data.cycleNumber}`
        : 'Current cycle';

  return (
    <section aria-labelledby="leaderboard-heading" className="kb-card p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--color-border-subtle)] pb-4">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-accent-primary)]/14 text-[var(--color-accent-primary)]"
          >
            <TrophyIcon className="h-5 w-5" />
          </span>
          <div>
            <h2 id="leaderboard-heading" className="kb-heading-page text-lg sm:text-xl">
              Leaderboard
            </h2>
            <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
              {scopeLabel} · Updates automatically when overs settle
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Leaderboard scope"
            className="inline-flex rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-0.5 text-xs"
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
                      ? 'kb-focus min-h-9 rounded-md bg-[var(--color-accent-primary)]/18 px-3 py-1 font-semibold text-[var(--color-accent-primary-text)]'
                      : 'kb-focus min-h-9 rounded-md px-3 py-1 font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]'
                  }
                >
                  {tabScope === 'all' ? 'All cycles' : 'Current cycle'}
                </button>
              );
            })}
          </div>

          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            disabled={!isOnline}
            onClick={() => void loadLeaderboard(scope)}
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            <span>{isOnline ? 'Refresh' : 'Offline'}</span>
          </Button>
        </div>
      </div>

      {!isOnline && (
        <div
          role="status"
          aria-live="polite"
          className="mt-4 rounded-[var(--radius-control)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-3.5 py-2.5 text-xs text-[var(--color-status-warning-text)]"
        >
          Offline — showing last loaded leaderboard snapshot. Rankings refresh when connectivity returns.
        </div>
      )}

      {error && !data ? (
        <div className="mt-4">
          <ErrorBanner message={error} onRetry={isOnline ? () => void loadLeaderboard(scope) : undefined} />
        </div>
      ) : loading && !data ? (
        <div className="mt-4">
          <SkeletonTable rows={5} />
        </div>
      ) : entries.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No settled predictions yet"
            description="Predict an upcoming over to appear on the standings once it settles."
          />
        </div>
      ) : (
        <div className="mt-5 space-y-5">
          {/* Top-3 podium (strictly distinct ranks) OR honest tied leaders grid */}
          <div>
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <p className="kb-label">
                {distinctPodium ? 'Top Ranked' : 'Top Ranked (Tied Positions)'}
              </p>
              <span className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                Showing {entries.length} of {data?.total ?? entries.length} ranked fans
              </span>
            </div>

            {distinctPodium && topThree.length === 3 ? (
              <div className="grid gap-3 sm:grid-cols-3 sm:items-end">
                <PodiumCard
                  entry={topThree[1]!}
                  isMe={user?.id === topThree[1]!.userId}
                  highlightOrder="sm:order-1"
                />
                <PodiumCard
                  entry={topThree[0]!}
                  isMe={user?.id === topThree[0]!.userId}
                  highlightOrder="sm:order-2 sm:py-5"
                />
                <PodiumCard
                  entry={topThree[2]!}
                  isMe={user?.id === topThree[2]!.userId}
                  highlightOrder="sm:order-3"
                />
              </div>
            ) : (
              <div
                className={`grid gap-3 ${
                  topThree.length === 1
                    ? 'sm:grid-cols-1 sm:max-w-xs'
                    : topThree.length === 2
                      ? 'sm:grid-cols-2'
                      : 'sm:grid-cols-3'
                }`}
              >
                {topThree.map((entry) => (
                  <PodiumCard
                    key={entry.userId}
                    entry={entry}
                    isMe={user?.id === entry.userId}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Current-user rank summary (never fabricates rank when outside top 50) */}
          {isAuthenticated && user && (
            <div className="kb-card-muted flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
              {myEntry ? (
                <>
                  <div className="flex items-center gap-2.5">
                    <span className="font-[var(--font-score)] text-2xl font-bold text-[var(--color-accent-primary-text)] tabular-nums">
                      #{myEntry.rank}
                    </span>
                    <div>
                      <p className="font-semibold text-[var(--color-text-primary)]">
                        Your standing ({scopeLabel})
                      </p>
                      <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                        {myEntry.exactHits} exact · {myEntry.adjacentHits} adjacent ·{' '}
                        {myEntry.settledPredictions} settled
                      </p>
                    </div>
                  </div>
                  <p className="font-[var(--font-score)] text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {myEntry.points} pts
                  </p>
                </>
              ) : (
                <p className="text-[var(--color-text-secondary)]">
                  Your account is not in the currently loaded top {entries.length} rankings for{' '}
                  {scopeLabel}.
                </p>
              )}
            </div>
          )}

          {/* Full loaded standings table preserving server order and tie ranks */}
          <DataTableContainer>
            <table className="w-full min-w-[480px] text-left text-sm">
              <caption className="sr-only">Fan prediction leaderboard ({scopeLabel})</caption>
              <thead>
                <tr className="border-b border-[var(--color-border-subtle)] text-[11px] uppercase tracking-wider text-[var(--color-text-secondary)]">
                  <th scope="col" className="pb-2 pr-3">Rank</th>
                  <th scope="col" className="pb-2 pr-3">Fan</th>
                  <th scope="col" className="pb-2 pr-3 text-right">Pts</th>
                  <th scope="col" className="pb-2 pr-3 text-right">Exact</th>
                  <th scope="col" className="pb-2 pr-3 text-right">Adj</th>
                  <th scope="col" className="pb-2 pr-3 text-right">Settled</th>
                  <th scope="col" className="pb-2 text-right">Acc</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border-subtle)]/70">
                {entries.map((entry) => {
                  const isMe = user?.id === entry.userId;
                  const bumped = changedUserIds.has(entry.userId);
                  const accuracy = computeLeaderboardAccuracy(entry);
                  return (
                    <tr
                      key={entry.userId}
                      className={`${
                        isMe
                          ? 'bg-[var(--color-accent-primary)]/12 text-[var(--color-text-primary)]'
                          : 'text-[var(--color-text-primary)] hover:bg-[var(--color-bg-surface)]/45'
                      } ${bumped ? 'kb-anim-point-bump' : ''}`}
                    >
                      <td className="py-2.5 pr-3 font-mono text-xs font-semibold tabular-nums text-[var(--color-text-secondary)]">
                        #{entry.rank}
                      </td>
                      <td className="py-2.5 pr-3 font-medium">
                        <span className="inline-flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-surface)] text-[10px] font-bold text-[var(--color-text-primary)]"
                          >
                            {getUserInitials(entry.name)}
                          </span>
                          <span className="max-w-44 truncate">{entry.name}</span>
                          {isMe && <Badge tone="emerald">You</Badge>}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 text-right font-[var(--font-score)] text-xl font-bold tabular-nums text-[var(--color-accent-primary-text)]">
                        {entry.points}
                      </td>
                      <td className="py-2.5 pr-3 text-right font-semibold tabular-nums text-[#1866DB]">
                        {entry.exactHits}
                      </td>
                      <td className="py-2.5 pr-3 text-right tabular-nums text-[var(--color-accent-predict-text)]">
                        {entry.adjacentHits}
                      </td>
                      <td className="py-2.5 pr-3 text-right tabular-nums text-[var(--color-text-secondary)]">
                        {entry.settledPredictions}
                      </td>
                      <td className="py-2.5 text-right font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
                        {accuracy !== null ? `${accuracy}%` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </DataTableContainer>
        </div>
      )}
    </section>
  );
}
