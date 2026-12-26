import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { fetchInningsSummariesRequest } from '../api/innings-summary';
import {
  fetchMatchAnalyticsRequest,
  fetchRecentBallsRequest,
  fetchScorecardWithMetaRequest,
} from '../api/matches';
import {
  applyHomeBallToRecentFeed,
  applyHomeCommentaryToFeed,
  useHomeMatchesStream,
  type HomeBallUpdateMeta,
} from '../hooks/useHomeMatchesStream';
import { fetchLeaderboardRequest, type LeaderboardEntry } from '../api/predictions';
import { AppShell } from '../components/AppShell';
import {
  FeaturedMatchCard,
  FeaturedMatchSkeleton,
  MatchSummaryCard,
} from '../components/FeaturedMatchCard';
import {
  AiInsightsSection,
  BackToTopButton,
  InstallAppBanner,
  LatestUpdatesSection,
  MatchHighlightsSection,
  PredictPreviewSection,
  RecentResultsSection,
  TopPerformersSection,
  TopPredictorsSection,
  type SectionAsyncState,
} from '../components/HomeSections';
import { RefreshIcon } from '../components/Icons';
import { Button, EmptyState, ErrorBanner, StatusIndicator } from '../components/ui';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { formatSyncedAt } from '../lib/pwa';
import type {
  BallEvent,
  CommentaryStreamEvent,
  InningsSummaryApiResponse,
  InningsSummaryStreamEvent,
  MatchAnalyticsDto,
  MatchScorecard,
  MatchSummary,
} from '../types/realtime';

function selectFeaturedMatch(
  matches: ReadonlyArray<MatchSummary>,
  selectedId: string | null,
): MatchSummary | null {
  if (matches.length === 0) return null;
  if (selectedId) {
    const chosen = matches.find((m) => m.id === selectedId);
    if (chosen) return chosen;
  }
  return matches.find((m) => m.status === 'LIVE') ?? matches[0]!;
}

/**
 * Full scrollable Cricbuzz-inspired Krikbuzz Live homepage portal:
 * 1. Featured live match scoreboard (+ compact score strip)
 * 2. Latest Match Updates (5-8 real deliveries)
 * 3. Match Highlights (CRR, RRR, partnership, boundaries, extras, wickets)
 * 4. Top Performers (leading batter & bowler from scorecard)
 * 5. Predict & Win Points (virtual leaderboard points preview)
 * 6. Top Predictors (lazy-loaded top 3 leaderboard entries)
 * 7. AI Match Insights (lazy-loaded persisted summaries — ZERO AI quota consumed)
 * 8. Recent Match Results (completed simulation cycles from analytics)
 * 9. Install App promotional banner (hidden when standalone)
 * 10. Professional footer (in AppShell)
 */
export function HomePage() {
  const isOnline = useOnlineStatus();
  const [selectedMatchId, setSelectedMatchId] = useState<string | null>(null);
  const selectedMatchIdRef = useRef<string | null>(null);
  selectedMatchIdRef.current = selectedMatchId;
  const activeMatchIdRef = useRef<string>('demo');
  const secondaryRefreshTimerRef = useRef<number | null>(null);
  const secondaryAbortRef = useRef<AbortController | null>(null);
  const leaderboardFetchedRef = useRef<string | null>(null);
  const insightsFetchedRef = useRef<string | null>(null);
  const initialSecondaryLoadedForRef = useRef<string | null>(null);

  const [ballsState, setBallsState] = useState<SectionAsyncState<BallEvent[]>>({
    status: 'idle',
    data: null,
    error: null,
  });
  const [scorecardState, setScorecardState] = useState<SectionAsyncState<MatchScorecard>>({
    status: 'idle',
    data: null,
    error: null,
  });
  const [analyticsState, setAnalyticsState] = useState<SectionAsyncState<MatchAnalyticsDto>>({
    status: 'idle',
    data: null,
    error: null,
  });
  const [leaderboardState, setLeaderboardState] = useState<SectionAsyncState<LeaderboardEntry[]>>({
    status: 'idle',
    data: null,
    error: null,
  });
  const [insightsState, setInsightsState] = useState<SectionAsyncState<InningsSummaryApiResponse>>({
    status: 'idle',
    data: null,
    error: null,
  });

  const matchesAbortRef = useRef<AbortController | null>(null);

  const loadSecondaryMatchData = useCallback(async (match: MatchSummary, options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    secondaryAbortRef.current?.abort();
    const controller = new AbortController();
    secondaryAbortRef.current = controller;
    const requestedMatchId = match.id;

    const sinceSeq = Math.max(0, match.lastSeq - 8);
    if (!silent) {
      setBallsState((prev) => (prev.data ? prev : { status: 'loading', data: null, error: null }));
      setScorecardState((prev) => (prev.data ? prev : { status: 'loading', data: null, error: null }));
      setAnalyticsState((prev) => (prev.data ? prev : { status: 'loading', data: null, error: null }));
    }

    const [ballsRes, scorecardRes, analyticsRes] = await Promise.allSettled([
      fetchRecentBallsRequest(requestedMatchId, sinceSeq, undefined, controller.signal),
      fetchScorecardWithMetaRequest(requestedMatchId, undefined, controller.signal),
      fetchMatchAnalyticsRequest(requestedMatchId, undefined, undefined, controller.signal),
    ]);

    if (controller.signal.aborted || activeMatchIdRef.current !== requestedMatchId) return;

    if (ballsRes.status === 'fulfilled') {
      setBallsState({ status: 'loaded', data: ballsRes.value, error: null });
    } else if (!silent) {
      setBallsState({
        status: 'error',
        data: null,
        error: ballsRes.reason instanceof Error ? ballsRes.reason.message : 'Unable to load balls',
      });
    }

    if (scorecardRes.status === 'fulfilled') {
      setScorecardState({ status: 'loaded', data: scorecardRes.value.scorecard, error: null });
    } else if (!silent) {
      setScorecardState({
        status: 'error',
        data: null,
        error:
          scorecardRes.reason instanceof Error
            ? scorecardRes.reason.message
            : 'Unable to load scorecard',
      });
    }

    if (analyticsRes.status === 'fulfilled') {
      setAnalyticsState({ status: 'loaded', data: analyticsRes.value, error: null });
    } else if (!silent) {
      setAnalyticsState({
        status: 'error',
        data: null,
        error:
          analyticsRes.reason instanceof Error
            ? analyticsRes.reason.message
            : 'Unable to load analytics',
      });
    }
  }, []);

  const refreshInsightsIfLoaded = useCallback((matchId: string) => {
    if (!isOnline || insightsFetchedRef.current !== matchId) return;
    void fetchInningsSummariesRequest(matchId)
      .then((res) => {
        if (activeMatchIdRef.current !== matchId) return;
        setInsightsState({ status: 'loaded', data: res, error: null });
      })
      .catch(() => undefined);
  }, [isOnline]);

  const refreshLeaderboardIfLoaded = useCallback((matchId: string) => {
    if (!isOnline || leaderboardFetchedRef.current !== matchId) return;
    void fetchLeaderboardRequest(matchId, 'all')
      .then((res) => {
        if (activeMatchIdRef.current !== matchId) return;
        setLeaderboardState({ status: 'loaded', data: res.leaderboard, error: null });
      })
      .catch(() => undefined);
  }, [isOnline]);

  const scheduleSilentSecondaryRefresh = useCallback(
    (match: MatchSummary) => {
      if (!isOnline) return;
      if (secondaryRefreshTimerRef.current !== null) return;
      secondaryRefreshTimerRef.current = window.setTimeout(() => {
        secondaryRefreshTimerRef.current = null;
        if (activeMatchIdRef.current !== match.id) return;
        void loadSecondaryMatchData(match, { silent: true });
      }, 300);
    },
    [isOnline, loadSecondaryMatchData],
  );

  const handleStreamBall = useCallback(
    (matchId: string, ball: BallEvent, meta: HomeBallUpdateMeta) => {
      if (matchId !== activeMatchIdRef.current) return;
      // Prepend live ball immediately into Latest Match Updates with zero HTTP calls.
      setBallsState((prev) => ({
        status: 'loaded',
        data: applyHomeBallToRecentFeed(prev.data ?? [], ball, 8),
        error: null,
      }));
      // Silently coalesce scorecard/analytics refresh ONLY on meaningful boundaries (no per-ball spam).
      if (
        meta.overCompleted ||
        meta.isWicket ||
        meta.transitioned ||
        meta.looksMatchTerminal
      ) {
        const currentMatch = {
          id: matchId,
          lastSeq: ball.seq,
        } as MatchSummary;
        scheduleSilentSecondaryRefresh(currentMatch);
      }
      if (meta.cycleChanged || meta.overCompleted) {
        refreshLeaderboardIfLoaded(matchId);
      }
      if (meta.cycleChanged || meta.inningsChanged) {
        refreshInsightsIfLoaded(matchId);
      }
    },
    [scheduleSilentSecondaryRefresh, refreshLeaderboardIfLoaded, refreshInsightsIfLoaded],
  );

  const handleStreamCommentary = useCallback((matchId: string, event: CommentaryStreamEvent) => {
    if (matchId !== activeMatchIdRef.current) return;
    setBallsState((prev) => {
      if (!prev.data) return prev;
      const next = applyHomeCommentaryToFeed(prev.data, event);
      return next === prev.data ? prev : { ...prev, data: next };
    });
  }, []);

  const handleStreamSummary = useCallback((matchId: string, event: InningsSummaryStreamEvent) => {
    if (matchId !== activeMatchIdRef.current) return;
    // Update already-persisted AI insights directly from WebSocket without making any AI request.
    setInsightsState((prev) => {
      if (prev.data && prev.data.cycleNumber !== event.cycleNumber) return prev;
      const nextEntry = {
        inningsNumber: event.inningsNumber,
        inningsId: event.summary.inningsId,
        inningsStatus: 'COMPLETED' as const,
        status: 'COMPLETED' as const,
        errorCode: null,
        attempts: 1,
        maxAttempts: 3,
        summary: event.summary,
      };
      if (!prev.data) {
        return {
          status: 'loaded',
          error: null,
          data: {
            matchId,
            cycleNumber: event.cycleNumber,
            cycleStatus: 'LIVE',
            summaries: [nextEntry],
          },
        };
      }
      const existingIdx = prev.data.summaries.findIndex(
        (s) => s.inningsId === event.summary.inningsId || s.inningsNumber === event.inningsNumber,
      );
      const nextSummaries = [...prev.data.summaries];
      if (existingIdx >= 0) nextSummaries[existingIdx] = nextEntry;
      else nextSummaries.push(nextEntry);
      nextSummaries.sort((a, b) => a.inningsNumber - b.inningsNumber);
      return { status: 'loaded', error: null, data: { ...prev.data, summaries: nextSummaries } };
    });
  }, []);

  const handleMatchesRefreshed = useCallback(
    (matches: MatchSummary[]) => {
      const featured = selectFeaturedMatch(matches, selectedMatchIdRef.current);
      if (!featured) return;
      activeMatchIdRef.current = featured.id;
      if (initialSecondaryLoadedForRef.current !== featured.id) {
        initialSecondaryLoadedForRef.current = featured.id;
        void loadSecondaryMatchData(featured);
      }
    },
    [loadSecondaryMatchData],
  );

  const { matchesState, refresh } = useHomeMatchesStream({
    isOnline,
    onBallEvent: handleStreamBall,
    onCommentaryEvent: handleStreamCommentary,
    onInningsSummaryEvent: handleStreamSummary,
    onMatchesRefreshed: handleMatchesRefreshed,
  });

  const loadMatches = useCallback(async () => {
    leaderboardFetchedRef.current = null;
    insightsFetchedRef.current = null;
    initialSecondaryLoadedForRef.current = null;
    await refresh();
  }, [refresh]);

  useEffect(() => {
    return () => {
      matchesAbortRef.current?.abort();
      secondaryAbortRef.current?.abort();
      if (secondaryRefreshTimerRef.current !== null) {
        window.clearTimeout(secondaryRefreshTimerRef.current);
        secondaryRefreshTimerRef.current = null;
      }
    };
  }, []);

  const loadedMatches = matchesState.status === 'loaded' ? matchesState.matches : [];
  const featuredMatch = selectFeaturedMatch(loadedMatches, selectedMatchId);
  const secondaryMatches = featuredMatch
    ? loadedMatches.filter((m) => m.id !== featuredMatch.id)
    : [];
  const isStaleOrOffline =
    !isOnline || (matchesState.status === 'loaded' && matchesState.source === 'cache');
  const activeMatchId = featuredMatch?.id ?? 'demo';
  activeMatchIdRef.current = activeMatchId;

  const handleSelectPreview = useCallback(
    (matchId: string) => {
      const target = loadedMatches.find((m) => m.id === matchId);
      if (!target || target.id === activeMatchId) return;
      setSelectedMatchId(matchId);
      activeMatchIdRef.current = matchId;
      initialSecondaryLoadedForRef.current = matchId;
      if (secondaryRefreshTimerRef.current !== null) {
        window.clearTimeout(secondaryRefreshTimerRef.current);
        secondaryRefreshTimerRef.current = null;
      }
      leaderboardFetchedRef.current = null;
      insightsFetchedRef.current = null;
      setBallsState({ status: 'loading', data: null, error: null });
      setScorecardState({ status: 'loading', data: null, error: null });
      setAnalyticsState({ status: 'loading', data: null, error: null });
      setLeaderboardState({ status: 'idle', data: null, error: null });
      setInsightsState({ status: 'idle', data: null, error: null });
      void loadSecondaryMatchData(target);
      if (isOnline) {
        leaderboardFetchedRef.current = target.id;
        insightsFetchedRef.current = target.id;
        setLeaderboardState({ status: 'loading', data: null, error: null });
        setInsightsState({ status: 'loading', data: null, error: null });
        void fetchLeaderboardRequest(target.id, 'all')
          .then((res) => {
            if (selectedMatchIdRef.current !== target.id) return;
            setLeaderboardState({ status: 'loaded', data: res.leaderboard, error: null });
          })
          .catch((err) => {
            if (selectedMatchIdRef.current !== target.id) return;
            setLeaderboardState({
              status: 'error',
              data: null,
              error: err instanceof Error ? err.message : 'Unable to load leaderboard',
            });
          });
        void fetchInningsSummariesRequest(target.id)
          .then((res) => {
            if (selectedMatchIdRef.current !== target.id) return;
            setInsightsState({ status: 'loaded', data: res, error: null });
          })
          .catch((err) => {
            if (selectedMatchIdRef.current !== target.id) return;
            setInsightsState({
              status: 'error',
              data: null,
              error: err instanceof Error ? err.message : 'Unable to load AI summaries',
            });
          });
      }
    },
    [activeMatchId, isOnline, loadSecondaryMatchData, loadedMatches],
  );

  // Below-the-fold lazy fetch: Top Predictors
  const handleLeaderboardVisible = useCallback(() => {
    if (!isOnline || leaderboardFetchedRef.current === activeMatchId) return;
    const requestedId = activeMatchId;
    leaderboardFetchedRef.current = requestedId;
    setLeaderboardState({ status: 'loading', data: null, error: null });
    void fetchLeaderboardRequest(requestedId, 'all')
      .then((res) => {
        if (activeMatchIdRef.current !== requestedId) return;
        setLeaderboardState({ status: 'loaded', data: res.leaderboard, error: null });
      })
      .catch((err) => {
        if (activeMatchIdRef.current !== requestedId) return;
        setLeaderboardState({
          status: 'error',
          data: null,
          error: err instanceof Error ? err.message : 'Unable to load leaderboard',
        });
      });
  }, [activeMatchId, isOnline]);

  // Below-the-fold lazy fetch: Persisted AI Innings Summaries (zero AI generation / zero quota!)
  const handleInsightsVisible = useCallback(() => {
    if (!isOnline || insightsFetchedRef.current === activeMatchId) return;
    const requestedId = activeMatchId;
    insightsFetchedRef.current = requestedId;
    setInsightsState({ status: 'loading', data: null, error: null });
    void fetchInningsSummariesRequest(requestedId)
      .then((res) => {
        if (activeMatchIdRef.current !== requestedId) return;
        setInsightsState({ status: 'loaded', data: res, error: null });
      })
      .catch((err) => {
        if (activeMatchIdRef.current !== requestedId) return;
        setInsightsState({
          status: 'error',
          data: null,
          error: err instanceof Error ? err.message : 'Unable to load AI summaries',
        });
      });
  }, [activeMatchId, isOnline]);

  return (
    <AppShell>
      <div className="space-y-4">
        {/* Compact Cricbuzz-style Live Match Strip */}
        {loadedMatches.length > 0 && (
          <section
            aria-label="Live match strip"
            className="kb-scrollbar-subtle -mx-3 flex items-stretch gap-2 overflow-x-auto bg-[#4A4A4A] px-3 py-2 sm:mx-0 sm:rounded-[var(--radius-card)] sm:px-3"
          >
            {loadedMatches.map((m) => {
              const inn = m.currentInnings;
              const isSelected = m.id === featuredMatch?.id;
              return (
                <div
                  key={m.id}
                  className={`flex min-w-60 shrink-0 items-center justify-between gap-3 rounded-[var(--radius-control)] border bg-white px-3 py-1.5 text-xs text-[#222222] shadow-sm ${
                    isSelected ? 'border-[#009270] ring-1 ring-[#009270]' : 'border-transparent'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => handleSelectPreview(m.id)}
                    aria-pressed={isSelected}
                    className="kb-focus min-w-0 flex-1 text-left"
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`inline-block h-1.5 w-1.5 rounded-full ${
                          isStaleOrOffline
                            ? 'bg-[#666666]'
                            : m.status === 'LIVE'
                              ? 'bg-[#D32F2F] kb-live-pulse'
                              : 'bg-[#006B52]'
                        }`}
                      />
                      <span className="truncate font-bold uppercase tracking-wide text-[#222222]">
                        {m.teamA.code} vs {m.teamB.code}
                      </span>
                      <span
                        className={`rounded px-1 py-0.5 text-[9px] font-bold uppercase ${
                          m.status === 'COMPLETED'
                            ? 'bg-[#EEEEEE] text-[#444444]'
                            : 'bg-[#E6F4F1] text-[#006B52]'
                        }`}
                      >
                        {m.status === 'COMPLETED' ? 'Done' : 'Sim'}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-[11px] text-[#666666]">
                      {m.status === 'COMPLETED' && m.resultSummary
                        ? m.resultSummary
                        : inn
                          ? `${inn.battingTeam} ${inn.runs}/${inn.wickets} (${inn.overs})`
                          : `Cycle #${m.cycleNumber}`}
                    </p>
                  </button>
                  <Link
                    to={`/matches/${encodeURIComponent(m.id)}`}
                    className="kb-focus shrink-0 font-bold text-[#1866DB] hover:underline"
                  >
                    Match ›
                  </Link>
                </div>
              );
            })}
          </section>
        )}

        {/* Compact Editorial Header */}
        <section className="flex flex-wrap items-center justify-between gap-2 border-b border-[#CCCCCC] pb-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="kb-heading-display">Live Cricket Match Centre</h1>
              {!isOnline && <StatusIndicator kind="offline" label="Offline" announce={false} />}
            </div>
            <p className="mt-0.5 text-xs text-[#555555]">
              Live scores, ball-by-ball updates, full scorecards, predictions, and grounded AI insights.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={matchesState.status === 'loading'}
            onClick={() => void loadMatches()}
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </Button>
        </section>

        {isStaleOrOffline && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-[var(--radius-control)] border border-[#D97706]/45 bg-[#FEF3C7] px-3.5 py-2 text-xs text-[#92400E]"
          >
            <strong className="font-bold">
              {!isOnline ? 'You are offline.' : 'Showing cached match snapshot.'}
            </strong>{' '}
            {matchesState.status === 'loaded' && matchesState.syncedAt
              ? `Last synced ${formatSyncedAt(matchesState.syncedAt)}.`
              : 'Reconnect to load the latest scores.'}{' '}
            Cached scores are not labeled as live.
          </div>
        )}

        {/* 1. Featured Live Match Scoreboard */}
        <section aria-labelledby="featured-match-heading" className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2
              id="featured-match-heading"
              className="kb-heading-section uppercase tracking-wide text-[#006B52]"
            >
              Featured Match
            </h2>
            <p className="text-[11px] text-[#555555]">
              Simulated T20 matches — not real international cricket scoring.
            </p>
          </div>

          {matchesState.status === 'loading' ? (
            <FeaturedMatchSkeleton />
          ) : matchesState.status === 'error' ? (
            <ErrorBanner
              title="Unable to load matches"
              message={matchesState.message}
              onRetry={() => void loadMatches()}
            />
          ) : featuredMatch ? (
            <FeaturedMatchCard match={featuredMatch} isStaleOrOffline={isStaleOrOffline} />
          ) : (
            <EmptyState
              title="No active matches"
              description="The backend returned zero matches. Start or initialize the demo simulator and check again."
              action={
                <Button variant="primary" size="sm" onClick={() => void loadMatches()}>
                  Check again
                </Button>
              }
            />
          )}
        </section>

        {secondaryMatches.length > 0 && (
          <section aria-labelledby="more-matches-heading" className="space-y-2">
            <h2
              id="more-matches-heading"
              className="kb-heading-section uppercase tracking-wide text-[#222222]"
            >
              More Matches
            </h2>
            <div className="grid gap-3 md:grid-cols-2">
              {secondaryMatches.map((match) => (
                <MatchSummaryCard
                  key={match.id}
                  match={match}
                  isStaleOrOffline={isStaleOrOffline}
                  onSelectPreview={handleSelectPreview}
                />
              ))}
            </div>
          </section>
        )}

        {/* 3. Match Highlights (full-width stat strip) */}
        <MatchHighlightsSection match={featuredMatch} analyticsState={analyticsState} />

        {/* Two-column editorial grid: Main content (Left) + Sidebar modules (Right) */}
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="min-w-0 space-y-4">
            {/* 2. Latest Match Updates */}
            <LatestUpdatesSection matchId={activeMatchId} state={ballsState} />

            {/* 4. Top Performers */}
            <TopPerformersSection matchId={activeMatchId} scorecardState={scorecardState} />

            {/* 5. Predict & Win Points */}
            <PredictPreviewSection match={featuredMatch} />

            {/* 8. Recent Match Results */}
            <RecentResultsSection matchId={activeMatchId} analyticsState={analyticsState} />
          </div>

          <aside className="min-w-0 space-y-4">
            {/* 6. Top Predictors (lazy-loaded on scroll) */}
            <TopPredictorsSection
              matchId={activeMatchId}
              state={leaderboardState}
              onVisible={handleLeaderboardVisible}
            />

            {/* 7. AI Match Insights (lazy-loaded persisted summaries, zero AI quota!) */}
            <AiInsightsSection
              matchId={activeMatchId}
              state={insightsState}
              onVisible={handleInsightsVisible}
            />
          </aside>
        </div>

        {/* 9. Install App Promotional Banner (hidden automatically in standalone mode) */}
        <InstallAppBanner />
      </div>

      <BackToTopButton />
    </AppShell>
  );
}
