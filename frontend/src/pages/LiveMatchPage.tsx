import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import {
  fetchCommentaryStateRequest,
  type CommentaryStatusMode,
} from '../api/ask';
import { AppShell } from '../components/AppShell';
import { AskMatchPanel } from '../components/AskMatchPanel';
import { BallFeedPanel } from '../components/BallFeedPanel';
import { ChatPanel } from '../components/ChatPanel';
import { InningsSummaryPanel } from '../components/InningsSummaryPanel';
import {
  BroadcastIcon,
  ChatIcon,
  SparklesIcon,
  TableIcon,
  TargetIcon,
  TrophyIcon,
} from '../components/Icons';
import { LeaderboardPanel } from '../components/LeaderboardPanel';
import { PredictionPanel } from '../components/PredictionPanel';
import { ScoreboardHeader } from '../components/ScoreboardHeader';
import { ScorecardPanel } from '../components/ScorecardPanel';
import { WicketAlertControl } from '../components/WicketAlertControl';
import { ConnectionBadge, EmptyState, ErrorBanner, LoadingBlock } from '../components/ui';
import { useMatchStream } from '../hooks/useMatchStream';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getNextTabIndex } from '../lib/match-ui';
import { classifyConnectivity, formatSyncedAt } from '../lib/pwa';
import type { ChatStreamEvent, InningsSummaryStreamEvent } from '../types/realtime';

type MatchTabId = 'live' | 'scorecard' | 'predictions' | 'leaderboard' | 'chat' | 'ask';

const MATCH_TABS: ReadonlyArray<{ id: MatchTabId; label: string; icon: ReactNode }> = [
  { id: 'live', label: 'Live', icon: <BroadcastIcon className="h-4 w-4" /> },
  { id: 'scorecard', label: 'Scorecard', icon: <TableIcon className="h-4 w-4" /> },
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
  const matchId = id?.trim() || 'demo';
  const [activeTab, setActiveTab] = useState<MatchTabId>('live');
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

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
  const {
    status,
    match,
    recentBalls,
    lastAppliedSeq,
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

  return (
    <AppShell headerExtra={<ConnectionBadge status={status} />}>
      {status === 'offline' && !match ? (
        <div className="mx-auto my-8 max-w-xl">
          <EmptyState
            title="You are offline"
            description="No saved match snapshot is cached on this device yet. Reconnect once to load the match and store the latest scorecard for offline access."
            action={
              <button
                type="button"
                onClick={retry}
                className="kb-focus rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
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
          {connectivity !== 'online-live' && (
            <div
              role="status"
              aria-live="polite"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200"
            >
              <div className="min-w-0">
                <strong className="font-semibold text-amber-100">
                  {connectivity === 'network-offline'
                    ? 'Offline Mode'
                    : connectivity === 'reconnecting'
                      ? 'Reconnecting to Live Stream'
                      : connectivity === 'backend-unavailable'
                        ? 'Backend Unavailable'
                        : 'Live Stream Disconnected'}
                </strong>
                <span className="ml-2 text-amber-200/90">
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
                  className="kb-focus shrink-0 rounded-lg border border-amber-400/50 bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30"
                >
                  Open Saved Scorecard
                </button>
              )}
            </div>
          )}

          <ScoreboardHeader
            match={match}
            status={status}
            lastAppliedSeq={lastAppliedSeq}
            isFromCache={isFromCache}
            snapshotSyncedAt={snapshotSyncedAt}
            errorMessage={errorMessage}
            onRetry={retry}
          />

          <div
            role="tablist"
            aria-label="Match centre sections"
            className="kb-scrollbar-subtle -mx-4 flex gap-1.5 overflow-x-auto border-b border-pitch-800 px-4 pb-px sm:mx-0 sm:px-0"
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
                      ? 'kb-focus inline-flex shrink-0 items-center gap-1.5 rounded-t-lg border-b-2 border-emerald-400 bg-emerald-500/10 px-3.5 py-2.5 text-sm font-semibold text-emerald-300 transition'
                      : 'kb-focus inline-flex shrink-0 items-center gap-1.5 rounded-t-lg border-b-2 border-transparent px-3.5 py-2.5 text-sm font-medium text-slate-400 transition hover:bg-pitch-900 hover:text-slate-100'
                  }
                >
                  {tab.icon}
                  <span className="whitespace-nowrap">{tab.label}</span>
                </button>
              );
            })}
          </div>

          <div
            id="match-panel-live"
            role="tabpanel"
            aria-labelledby="match-tab-live"
            hidden={activeTab !== 'live'}
            className="space-y-4 sm:space-y-5"
          >
            <WicketAlertControl matchId={match.id} />
            <BallFeedPanel recentBalls={recentBalls} commentaryMode={commentaryMode} />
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
          >
            <ScorecardPanel
              matchId={match.id}
              cycleNumber={match.cycleNumber}
              active={activeTab === 'scorecard'}
              wsStatus={status}
            />
          </div>

          <div
            id="match-panel-predictions"
            role="tabpanel"
            aria-labelledby="match-tab-predictions"
            hidden={activeTab !== 'predictions'}
          >
            <PredictionPanel
              matchId={match.id}
              cycleNumber={match.cycleNumber}
              refreshVersion={predictionRefreshVersion}
            />
          </div>

          <div
            id="match-panel-leaderboard"
            role="tabpanel"
            aria-labelledby="match-tab-leaderboard"
            hidden={activeTab !== 'leaderboard'}
          >
            <LeaderboardPanel
              matchId={match.id}
              refreshVersion={leaderboardVersion}
            />
          </div>

          <div
            id="match-panel-chat"
            role="tabpanel"
            aria-labelledby="match-tab-chat"
            hidden={activeTab !== 'chat'}
          >
            <ChatPanel
              matchId={match.id}
              syncVersion={chatSyncVersion}
              registerChatListener={registerChatListener}
            />
          </div>

          <div
            id="match-panel-ask"
            role="tabpanel"
            aria-labelledby="match-tab-ask"
            hidden={activeTab !== 'ask'}
          >
            <AskMatchPanel
              matchId={match.id}
              active={activeTab === 'ask'}
              streamStatus={status}
              isFromCache={isFromCache}
              hasMatchData={Boolean(match)}
            />
          </div>
        </div>
      )}
    </AppShell>
  );
}
