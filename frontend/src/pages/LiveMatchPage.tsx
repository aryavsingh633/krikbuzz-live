import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  fetchCommentaryStateRequest,
  type CommentaryStatusMode,
} from '../api/ask';
import { restartMatchCycleRequest } from '../api/matches';
import { useAuth } from '../context/AuthContext';
import { AppShell } from '../components/AppShell';
import { ChunkErrorBoundary } from '../components/ChunkErrorBoundary';
import { InningsSummaryPanel } from '../components/InningsSummaryPanel';
import {
  BroadcastIcon,
  ChatIcon,
  SparklesIcon,
  TableIcon,
  TargetIcon,
  TrophyIcon,
} from '../components/Icons';
import { MatchSidebar } from '../components/MatchSidebar';
import { MobileStickyScoreboard } from '../components/MobileStickyScoreboard';
import { ScoreboardHeader } from '../components/ScoreboardHeader';
import { WicketAlertControl } from '../components/WicketAlertControl';
import {
  Button,
  Card,
  ConnectionBadge,
  DeliveryChip,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  SectionHeader,
  SkeletonCard,
} from '../components/ui';
import { useMatchAnalytics } from '../hooks/useMatchAnalytics';
import { useMatchStream } from '../hooks/useMatchStream';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getNextTabIndex, parseMatchTabId, type MatchTabId } from '../lib/match-ui';
import { classifyConnectivity, formatSyncedAt } from '../lib/pwa';
import type { ChatStreamEvent, InningsSummaryStreamEvent } from '../types/realtime';

const ScorecardPanel = lazy(() =>
  import('../components/ScorecardPanel').then((m) => ({ default: m.ScorecardPanel })),
);
const BallFeedPanel = lazy(() =>
  import('../components/BallFeedPanel').then((m) => ({ default: m.BallFeedPanel })),
);
const StatsPanel = lazy(() =>
  import('../components/StatsPanel').then((m) => ({ default: m.StatsPanel })),
);
const PredictionPanel = lazy(() =>
  import('../components/PredictionPanel').then((m) => ({ default: m.PredictionPanel })),
);
const LeaderboardPanel = lazy(() =>
  import('../components/LeaderboardPanel').then((m) => ({ default: m.LeaderboardPanel })),
);
const ChatPanel = lazy(() =>
  import('../components/ChatPanel').then((m) => ({ default: m.ChatPanel })),
);
const AskMatchPanel = lazy(() =>
  import('../components/AskMatchPanel').then((m) => ({ default: m.AskMatchPanel })),
);

const MATCH_TABS: ReadonlyArray<{ id: MatchTabId; label: string; icon: ReactNode }> = [
  { id: 'live', label: 'Overview', icon: <BroadcastIcon className="h-4 w-4" /> },
  { id: 'scorecard', label: 'Scorecard', icon: <TableIcon className="h-4 w-4" /> },
  { id: 'commentary', label: 'Commentary', icon: <ChatIcon className="h-4 w-4" /> },
  { id: 'stats', label: 'Stats', icon: <SparklesIcon className="h-4 w-4" /> },
  { id: 'predictions', label: 'Predictions', icon: <TargetIcon className="h-4 w-4" /> },
  { id: 'leaderboard', label: 'Leaderboard', icon: <TrophyIcon className="h-4 w-4" /> },
  { id: 'chat', label: 'Fan Chat', icon: <ChatIcon className="h-4 w-4" /> },
  { id: 'ask', label: 'Ask the Match', icon: <SparklesIcon className="h-4 w-4" /> },
];

/**
 * Competition-ready tabbed Live Match Centre:
 * - Mounts ONE persistent `useMatchStream` above the tabs so switching tabs never opens
 *   duplicate WebSocket connections or triggers redundant HTTP snapshot requests.
 * - Keeps Live/Predictions/Leaderboard/Chat/Ask mounted cleanly with CSS `hidden` so live
 *   events, draft text, and conversation history survive tab switches without refetch storms.
 * - Only fetches GET /api/matches/:id/scorecard when the Scorecard tab is active.
 */
export function LiveMatchPage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const matchId = id?.trim() || 'demo';
  const queryTab = parseMatchTabId(searchParams.get('tab'));
  const [activeTab, setActiveTabState] = useState<MatchTabId>(queryTab);
  // Mount secondary panels lazily on first visit and keep them mounted once visited so drafts,
  // scroll positions, answers, and voice cleanup survive subsequent tab switches.
  const [visitedTabs, setVisitedTabs] = useState<Set<MatchTabId>>(
    () => new Set<MatchTabId>(['live', queryTab]),
  );
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setActiveTabState(queryTab);
    setVisitedTabs((prev) => {
      if (prev.has(queryTab)) return prev;
      const next = new Set(prev);
      next.add(queryTab);
      return next;
    });
  }, [queryTab]);

  const setActiveTab = useCallback(
    (tab: MatchTabId) => {
      setActiveTabState(tab);
      setVisitedTabs((prev) => {
        if (prev.has(tab)) return prev;
        const next = new Set(prev);
        next.add(tab);
        return next;
      });
      const next = new URLSearchParams(searchParams);
      if (tab === 'live') {
        next.delete('tab');
      } else {
        next.set('tab', tab);
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const chatListenerRef = useRef<((event: ChatStreamEvent) => void) | null>(null);
  const handleChatEvent = useCallback((event: ChatStreamEvent) => {
    chatListenerRef.current?.(event);
  }, []);
  const registerChatListener = useCallback(
    (listener: ((event: ChatStreamEvent) => void) | null) => {
      chatListenerRef.current = listener;
    },
    [],
  );

  const summaryListenerRef = useRef<((event: InningsSummaryStreamEvent) => void) | null>(null);
  const handleSummaryEvent = useCallback((event: InningsSummaryStreamEvent) => {
    summaryListenerRef.current?.(event);
  }, []);
  const registerSummaryListener = useCallback(
    (listener: ((event: InningsSummaryStreamEvent) => void) | null) => {
      summaryListenerRef.current = listener;
    },
    [],
  );

  const isOnline = useOnlineStatus();
  const { user, token } = useAuth();
  const [restartingCycle, setRestartingCycle] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const {
    status,
    match,
    recentBalls,
    lastAppliedSeq,
    replayThroughSeq,
    leaderboardVersion,
    predictionRefreshVersion,
    chatSyncVersion,
    commentarySyncVersion,
    summarySyncVersion,
    applyCatchUpCommentaries,
    isFromCache,
    snapshotSyncedAt,
    errorMessage,
    retry,
  } = useMatchStream({
    matchId,
    onChatEvent: handleChatEvent,
    onInningsSummaryEvent: handleSummaryEvent,
  });

  const connectivity = classifyConnectivity(isOnline, status, Boolean(match));
  const [selectedStatsCycle, setSelectedStatsCycle] = useState<number | undefined>(undefined);

  const queryTabRef = useRef(queryTab);
  queryTabRef.current = queryTab;

  useEffect(() => {
    setSelectedStatsCycle(undefined);
    setVisitedTabs(new Set<MatchTabId>(['live', queryTabRef.current]));
  }, [matchId]);

  const analyticsState = useMatchAnalytics({
    matchId,
    selectedCycle: selectedStatsCycle,
    liveCycleNumber: match?.cycleNumber ?? null,
    liveInningsNumber: match?.currentInnings?.inningsNumber ?? null,
    liveLegalBalls: match?.currentInnings?.legalBalls ?? null,
    matchStatus: match?.status ?? null,
    statsTabActive: activeTab === 'stats',
    isOnline,
  });

  const [commentaryMode, setCommentaryMode] = useState<CommentaryStatusMode | null>(null);
  const recentBallsRef = useRef(recentBalls);
  recentBallsRef.current = recentBalls;
  const prevCommSyncRef = useRef<number>(-1);

  useEffect(() => {
    prevCommSyncRef.current = -1;
    setCommentaryMode(null);
  }, [matchId]);

  useEffect(() => {
    if (commentarySyncVersion === prevCommSyncRef.current) return;
    prevCommSyncRef.current = commentarySyncVersion;
    const currentBalls = recentBallsRef.current;
    const minVisibleSeq =
      currentBalls.length > 0 ? Math.max(0, Math.min(...currentBalls.map((b) => b.seq)) - 1) : 0;
    const controller = new AbortController();
    void fetchCommentaryStateRequest(matchId, minVisibleSeq, undefined, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res.status) setCommentaryMode(res.status.mode);
        if (res.commentaries.length > 0) {
          applyCatchUpCommentaries(res.commentaries);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [commentarySyncVersion, matchId, applyCatchUpCommentaries]);

  const handleTabKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const nextIdx = getNextTabIndex(index, MATCH_TABS.length, event.key);
    if (nextIdx === null) return;
    event.preventDefault();
    const nextTab = MATCH_TABS[nextIdx]!;
    setActiveTab(nextTab.id);
    tabRefs.current[nextIdx]?.focus();
  };

  const handleRestartCycle = async () => {
    if (!isOnline || !token || user?.role !== 'ADMIN' || restartingCycle || !match) return;
    setRestartingCycle(true);
    setRestartError(null);
    try {
      await restartMatchCycleRequest(match.id, token);
      retry();
    } catch (err) {
      setRestartError(err instanceof Error ? err.message : 'Unable to start a new match cycle');
    } finally {
      setRestartingCycle(false);
    }
  };

  return (
    <AppShell
      headerExtra={
        match?.status === 'COMPLETED' ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-white/35 bg-white/15 px-2.5 py-1 text-[11px] font-bold text-white">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-white" />
            Completed
          </span>
        ) : (
          <ConnectionBadge status={status} onGreenHeader />
        )
      }
    >
      {status === 'offline' && !match ? (
        <div className="mx-auto my-8 max-w-xl">
          <EmptyState
            title="You are offline"
            description="No saved match snapshot is cached on this device yet. Reconnect once to load the match and store the latest scorecard for offline access."
            action={
              <button
                type="button"
                onClick={retry}
                className="kb-focus rounded-[var(--radius-control)] bg-[#009270] px-3.5 py-2 text-xs font-bold text-white hover:bg-[#00795C]"
              >
                Check connection
              </button>
            }
          />
        </div>
      ) : status === 'error' && !match ? (
        <div className="mx-auto my-8 max-w-xl">
          <ErrorBanner
            title="Unable to load match"
            message={errorMessage ?? 'Please check backend connectivity and try again.'}
            onRetry={retry}
          />
        </div>
      ) : !match ? (
        <section className="kb-card p-6">
          <LoadingBlock label="Loading live match snapshot" rows={5} />
        </section>
      ) : (
        <div className="space-y-4 sm:space-y-5">
          {match.status === 'COMPLETED' && (
            <div
              role="status"
              aria-live="polite"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[#009270]/35 bg-[#E6F4F1] px-4 py-3 text-xs text-[#004D3B]"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="font-bold text-[#004D3B]">
                  Match Completed · Cycle #{match.cycleNumber}
                  {match.resultSummary ? ` — ${match.resultSummary}` : ''}
                </p>
                <p className="text-[#2E574D]">
                  Final score, scorecard, commentary history, and analytics remain available.
                  Over predictions are closed for this completed cycle.
                </p>
                {restartError && (
                  <p className="font-semibold text-[#B71C1C]">{restartError}</p>
                )}
              </div>
              {user?.role === 'ADMIN' && (
                <Button
                  variant="primary"
                  size="sm"
                  loading={restartingCycle}
                  disabled={!isOnline}
                  onClick={() => void handleRestartCycle()}
                >
                  {restartingCycle ? 'Starting…' : 'Start New Cycle'}
                </Button>
              )}
            </div>
          )}

          {connectivity !== 'online-live' && match.status !== 'COMPLETED' && (
            <div
              role="status"
              aria-live="polite"
              className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[#D97706]/45 bg-[#FEF3C7] px-3.5 py-2 text-xs text-[#92400E]"
            >
              <div className="min-w-0">
                <strong className="font-bold text-[#78350F]">
                  {connectivity === 'network-offline'
                    ? 'Offline Mode'
                    : connectivity === 'reconnecting'
                      ? 'Reconnecting to Live Stream'
                      : connectivity === 'backend-unavailable'
                        ? 'Backend Unavailable'
                        : 'Live Stream Disconnected'}
                </strong>
                <span className="ml-2 text-[#92400E]">
                  {connectivity === 'network-offline'
                    ? 'You are viewing saved public match data. Live updates, chat, predictions, and AI actions resume when you reconnect.'
                    : isFromCache
                      ? 'Showing last saved snapshot while trying to reach the backend.'
                      : 'Attempting to catch up on missed deliveries automatically.'}
                  {snapshotSyncedAt ? ` Last synced ${formatSyncedAt(snapshotSyncedAt)}.` : ''}
                </span>
              </div>
              {activeTab !== 'scorecard' && (
                <button
                  type="button"
                  onClick={() => setActiveTab('scorecard')}
                  className="kb-focus shrink-0 rounded-[var(--radius-control)] border border-[#D97706]/50 bg-white px-2.5 py-1 text-[11px] font-bold text-[#92400E] hover:bg-[#FFFBEB]"
                >
                  Open Saved Scorecard
                </button>
              )}
            </div>
          )}

          {/* Quick switcher between simulated live matches */}
          {(matchId === 'demo' || matchId === 'demo-2') && (
            <nav
              aria-label="Switch live match"
              className="flex flex-wrap items-center gap-2 rounded-[var(--radius-control)] border border-[#DDDDDD] bg-white px-3 py-2 text-xs shadow-[var(--kb-shadow-card)]"
            >
              <span className="font-bold uppercase tracking-wide text-[#555555]">Live Matches:</span>
              <Link
                to={activeTab === 'live' ? '/matches/demo' : `/matches/demo?tab=${activeTab}`}
                aria-current={matchId === 'demo' ? 'page' : undefined}
                className={
                  matchId === 'demo'
                    ? 'kb-focus rounded-[var(--radius-chip)] bg-[#009270] px-2.5 py-1 font-bold text-white'
                    : 'kb-focus rounded-[var(--radius-chip)] border border-[#CCCCCC] bg-[#F5F5F5] px-2.5 py-1 font-semibold text-[#222222] hover:bg-[#E8E8E8]'
                }
              >
                IND vs AUS (Sim)
              </Link>
              <Link
                to={activeTab === 'live' ? '/matches/demo-2' : `/matches/demo-2?tab=${activeTab}`}
                aria-current={matchId === 'demo-2' ? 'page' : undefined}
                className={
                  matchId === 'demo-2'
                    ? 'kb-focus rounded-[var(--radius-chip)] bg-[#009270] px-2.5 py-1 font-bold text-white'
                    : 'kb-focus rounded-[var(--radius-chip)] border border-[#CCCCCC] bg-[#F5F5F5] px-2.5 py-1 font-semibold text-[#222222] hover:bg-[#E8E8E8]'
                }
              >
                ENG vs SA (Sim)
              </Link>
            </nav>
          )}

          <MobileStickyScoreboard
            match={match}
            status={status}
            isFromCache={isFromCache}
          />

          <ScoreboardHeader
            match={match}
            status={status}
            lastAppliedSeq={lastAppliedSeq}
            replayThroughSeq={replayThroughSeq}
            recentBalls={recentBalls}
            analytics={analyticsState.data}
            isFromCache={isFromCache}
            snapshotSyncedAt={snapshotSyncedAt}
            errorMessage={errorMessage}
            onRetry={retry}
          />

          <div
            role="tablist"
            aria-label="Match centre sections"
            className="kb-scrollbar-subtle flex gap-0 overflow-x-auto rounded-[var(--radius-card)] border border-[#DDDDDD] bg-white shadow-[var(--kb-shadow-card)]"
          >
            {MATCH_TABS.map((tab, idx) => {
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  id={`match-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={`match-panel-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(idx, e)}
                  className={
                    selected
                      ? 'kb-focus kb-tab-active-underline inline-flex min-h-11 shrink-0 items-center gap-1.5 bg-[#F2F9F7] px-3.5 py-2.5 text-[13px] font-bold text-[#006B52]'
                      : 'kb-focus inline-flex min-h-11 shrink-0 items-center gap-1.5 border-b-[3px] border-transparent px-3.5 py-2.5 text-[13px] font-semibold text-[#555555] hover:bg-[#F5F5F5] hover:text-[#222222]'
                  }
                >
                  {tab.icon}
                  <span className="whitespace-nowrap">{tab.label}</span>
                </button>
              );
            })}
          </div>

          <div
            key={matchId}
            className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_310px] xl:grid-cols-[minmax(0,1fr)_350px]"
          >
            <div className="min-w-0">
              <div
                id="match-panel-live"
                role="tabpanel"
                aria-labelledby="match-tab-live"
                hidden={activeTab !== 'live'}
                className={`space-y-4 sm:space-y-5 ${activeTab === 'live' ? 'kb-anim-tab-enter' : ''}`}
              >
                <WicketAlertControl matchId={match.id} />

                {/* Compact Overview preview linking directly to dedicated Commentary & Stats tabs */}
                <Card labelledBy="overview-feed-preview-heading">
                  <SectionHeader
                    id="overview-feed-preview-heading"
                    title="Latest Deliveries"
                    subtitle={
                      recentBalls.length > 0
                        ? `Most recent ${Math.min(6, recentBalls.length)} buffered deliveries`
                        : 'Waiting for next delivery'
                    }
                    action={
                      <div className="flex flex-wrap gap-2">
                        <Button variant="secondary" size="sm" onClick={() => setActiveTab('commentary')}>
                          Full Commentary
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => setActiveTab('stats')}>
                          Match Stats
                        </Button>
                      </div>
                    }
                  />
                  {recentBalls.length === 0 ? (
                    <p className="mt-3 text-xs text-[var(--color-text-secondary)]">
                      Connected and listening for deliveries.
                    </p>
                  ) : (
                    <ul className="mt-3 divide-y divide-[var(--color-border-subtle)]/70">
                      {recentBalls.slice(0, 6).map((ball) => (
                        <li key={ball.seq} className="flex items-start gap-3 py-2.5 text-xs">
                          <DeliveryChip eventCode={ball.eventCode} isWicket={ball.isWicket} size="sm" />
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-[var(--color-text-primary)]">
                              {ball.bowler} to {ball.batter}
                              <span className="ml-2 font-mono font-normal text-[var(--color-text-secondary)] tabular-nums">
                                Over {ball.over}.{ball.ballInOver}
                              </span>
                            </p>
                            <p className="mt-0.5 text-[var(--color-text-secondary)]">
                              {ball.description}
                            </p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>

                <InningsSummaryPanel
                  matchId={match.id}
                  currentCycleNumber={match.cycleNumber}
                  currentInningsNumber={match.currentInnings?.inningsNumber ?? null}
                  syncVersion={summarySyncVersion}
                  registerSummaryListener={registerSummaryListener}
                />
              </div>

              <div
                id="match-panel-scorecard"
                role="tabpanel"
                aria-labelledby="match-tab-scorecard"
                hidden={activeTab !== 'scorecard'}
                className={activeTab === 'scorecard' ? 'kb-anim-tab-enter' : undefined}
              >
                {visitedTabs.has('scorecard') && (
                  <ChunkErrorBoundary sectionLabel="Scorecard">
                    <Suspense fallback={<SkeletonCard rows={5} />}>
                      <ScorecardPanel
                        matchId={match.id}
                        cycleNumber={match.cycleNumber}
                        active={activeTab === 'scorecard'}
                        wsStatus={status}
                        lastAppliedSeq={lastAppliedSeq}
                        analytics={analyticsState.data}
                      />
                    </Suspense>
                  </ChunkErrorBoundary>
                )}
              </div>

              <div
                id="match-panel-commentary"
                role="tabpanel"
                aria-labelledby="match-tab-commentary"
                hidden={activeTab !== 'commentary'}
                className={activeTab === 'commentary' ? 'kb-anim-tab-enter' : undefined}
              >
                {visitedTabs.has('commentary') && (
                  <ChunkErrorBoundary sectionLabel="Commentary">
                    <Suspense fallback={<SkeletonCard rows={5} />}>
                      <BallFeedPanel
                        recentBalls={recentBalls}
                        commentaryMode={commentaryMode}
                        replayThroughSeq={replayThroughSeq}
                        isLiveConnected={status === 'live' && match.status === 'LIVE' && !isFromCache}
                      />
                    </Suspense>
                  </ChunkErrorBoundary>
                )}
              </div>

              <div
                id="match-panel-stats"
                role="tabpanel"
                aria-labelledby="match-tab-stats"
                hidden={activeTab !== 'stats'}
                className={activeTab === 'stats' ? 'kb-anim-tab-enter' : undefined}
              >
                {visitedTabs.has('stats') && (
                  <ChunkErrorBoundary sectionLabel="Match Stats">
                    <Suspense fallback={<SkeletonCard rows={5} />}>
                      <StatsPanel
                        analytics={analyticsState.data}
                        loading={analyticsState.loading}
                        error={analyticsState.error}
                        isStaleOffline={analyticsState.isStaleOffline}
                        selectedCycle={selectedStatsCycle}
                        onSelectCycle={setSelectedStatsCycle}
                        onRefresh={analyticsState.refresh}
                        isOnline={isOnline}
                      />
                    </Suspense>
                  </ChunkErrorBoundary>
                )}
              </div>

              <div
                id="match-panel-predictions"
                role="tabpanel"
                aria-labelledby="match-tab-predictions"
                hidden={activeTab !== 'predictions'}
                className={activeTab === 'predictions' ? 'kb-anim-tab-enter' : undefined}
              >
                {visitedTabs.has('predictions') && (
                  <ChunkErrorBoundary sectionLabel="Predictions">
                    <Suspense fallback={<SkeletonCard rows={5} />}>
                      <PredictionPanel
                        matchId={match.id}
                        cycleNumber={match.cycleNumber}
                        refreshVersion={predictionRefreshVersion}
                      />
                    </Suspense>
                  </ChunkErrorBoundary>
                )}
              </div>

              <div
                id="match-panel-leaderboard"
                role="tabpanel"
                aria-labelledby="match-tab-leaderboard"
                hidden={activeTab !== 'leaderboard'}
                className={activeTab === 'leaderboard' ? 'kb-anim-tab-enter' : undefined}
              >
                {visitedTabs.has('leaderboard') && (
                  <ChunkErrorBoundary sectionLabel="Leaderboard">
                    <Suspense fallback={<SkeletonCard rows={5} />}>
                      <LeaderboardPanel
                        matchId={match.id}
                        refreshVersion={leaderboardVersion}
                      />
                    </Suspense>
                  </ChunkErrorBoundary>
                )}
              </div>

              <div
                id="match-panel-chat"
                role="tabpanel"
                aria-labelledby="match-tab-chat"
                hidden={activeTab !== 'chat'}
                className={activeTab === 'chat' ? 'kb-anim-tab-enter' : undefined}
              >
                {visitedTabs.has('chat') && (
                  <ChunkErrorBoundary sectionLabel="Fan Chat">
                    <Suspense fallback={<SkeletonCard rows={5} />}>
                      <ChatPanel
                        matchId={match.id}
                        syncVersion={chatSyncVersion}
                        registerChatListener={registerChatListener}
                        wsStatus={status}
                      />
                    </Suspense>
                  </ChunkErrorBoundary>
                )}
              </div>

              <div
                id="match-panel-ask"
                role="tabpanel"
                aria-labelledby="match-tab-ask"
                hidden={activeTab !== 'ask'}
                className={activeTab === 'ask' ? 'kb-anim-tab-enter' : undefined}
              >
                {visitedTabs.has('ask') && (
                  <ChunkErrorBoundary sectionLabel="Ask the Match">
                    <Suspense fallback={<SkeletonCard rows={5} />}>
                      <AskMatchPanel
                        matchId={match.id}
                        active={activeTab === 'ask'}
                        streamStatus={status}
                        isFromCache={isFromCache}
                        hasMatchData={Boolean(match)}
                        currentInningsNumber={match.currentInnings?.inningsNumber ?? null}
                      />
                    </Suspense>
                  </ChunkErrorBoundary>
                )}
              </div>
            </div>

            <MatchSidebar
              match={match}
              latestBall={recentBalls[0] ?? null}
              commentaryMode={commentaryMode}
              activeTab={activeTab}
              onSelectTab={setActiveTab}
            />
          </div>

          {/* Mobile floating AI shortcut — routes to the single mounted Ask tab (never duplicates AskMatchPanel) */}
          {activeTab !== 'ask' && (
            <button
              type="button"
              onClick={() => setActiveTab('ask')}
              aria-label="Open Ask the Match AI assistant"
              className="kb-focus fixed right-4 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-20 inline-flex h-12 w-12 items-center justify-center rounded-full border border-[#6D28D9] bg-[#7C3AED] text-white shadow-lg hover:bg-[#6D28D9] md:hidden"
            >
              <SparklesIcon className="h-5 w-5" />
            </button>
          )}
        </div>
      )}
    </AppShell>
  );
}
