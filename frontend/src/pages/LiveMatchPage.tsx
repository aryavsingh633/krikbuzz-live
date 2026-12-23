import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  fetchCommentaryStateRequest,
  type CommentaryStatusMode,
} from '../api/ask';
import { AskMatchPanel } from '../components/AskMatchPanel';
import { ChatPanel } from '../components/ChatPanel';
import { LeaderboardPanel } from '../components/LeaderboardPanel';
import { PredictionPanel } from '../components/PredictionPanel';
import { useMatchStream } from '../hooks/useMatchStream';
import type { ChatStreamEvent, ConnectionStatus } from '../types/realtime';

const STATUS_META: Record<ConnectionStatus, { label: string; dotClass: string; textClass: string }> = {
  connecting: {
    label: 'Connecting',
    dotClass: 'bg-amber-400 animate-pulse',
    textClass: 'text-amber-200',
  },
  live: {
    label: 'Live',
    dotClass: 'bg-emerald-400',
    textClass: 'text-emerald-300',
  },
  reconnecting: {
    label: 'Reconnecting',
    dotClass: 'bg-amber-400 animate-pulse',
    textClass: 'text-amber-200',
  },
  offline: {
    label: 'Offline',
    dotClass: 'bg-slate-400',
    textClass: 'text-slate-300',
  },
  error: {
    label: 'Error',
    dotClass: 'bg-rose-400',
    textClass: 'text-rose-300',
  },
};

function badgeClass(eventCode: string, isWicket: boolean): string {
  if (isWicket) return 'bg-rose-500/20 text-rose-300 border-rose-500/40';
  if (eventCode === '4') return 'bg-sky-500/20 text-sky-300 border-sky-500/40';
  if (eventCode === '6') return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
  if (eventCode.startsWith('Wd') || eventCode.startsWith('Nb')) {
    return 'bg-amber-500/20 text-amber-200 border-amber-500/40';
  }
  return 'bg-slate-800 text-slate-200 border-slate-700';
}

export function LiveMatchPage() {
  const { id } = useParams<{ id: string }>();
  const matchId = id?.trim() || 'demo';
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

  const {
    status,
    match,
    recentBalls,
    lastAppliedSeq,
    leaderboardVersion,
    predictionRefreshVersion,
    chatSyncVersion,
    commentarySyncVersion,
    applyCatchUpCommentaries,
    errorMessage,
    retry,
  } = useMatchStream({ matchId, onChatEvent: handleChatEvent });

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
  const statusInfo = STATUS_META[status];
  const innings = match?.currentInnings ?? null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-8">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <Link
              to="/"
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-emerald-400"
            >
              ← Home
            </Link>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300">
              <span>Simulated Live</span>
            </span>
          </div>

          <div
            role="status"
            aria-live="polite"
            className="inline-flex items-center gap-2 rounded-full border border-slate-800 bg-slate-900 px-3 py-1 text-xs font-medium"
          >
            <span aria-hidden="true" className={`h-2 w-2 rounded-full ${statusInfo.dotClass}`} />
            <span className={statusInfo.textClass}>{statusInfo.label}</span>
          </div>
        </header>

        {status === 'error' && !match ? (
          <section className="rounded-xl border border-rose-500/30 bg-rose-950/30 p-6 text-center">
            <h1 className="text-lg font-semibold text-rose-200">Unable to load match</h1>
            <p className="mt-2 text-sm text-rose-100/80">{errorMessage ?? 'Please try again.'}</p>
            <button
              type="button"
              onClick={retry}
              className="mt-4 rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-400"
            >
              Retry
            </button>
          </section>
        ) : !match ? (
          <section aria-busy="true" className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
            <p className="text-sm text-slate-300">Loading match snapshot…</p>
          </section>
        ) : (
          <div className="space-y-6">
            <section
              aria-labelledby="scoreboard-title"
              className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 sm:p-6"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <h1 id="scoreboard-title" className="text-xl font-bold text-white sm:text-2xl">
                    {match.title}
                  </h1>
                  <p className="mt-1 text-xs text-slate-400">
                    {match.teamA.name} vs {match.teamB.name} · Cycle #{match.cycleNumber} · Seq{' '}
                    <span className="font-mono text-slate-300">{lastAppliedSeq}</span>
                  </p>
                </div>
                <span className="rounded bg-slate-800 px-2 py-0.5 text-xs font-medium text-slate-300">
                  {innings ? `Innings ${innings.inningsNumber}` : 'Pre-match'}
                </span>
              </div>

              {innings ? (
                <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <div className="col-span-2">
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
                      {innings.battingTeam} batting
                    </p>
                    <p className="mt-1 text-3xl font-bold tabular-nums text-white sm:text-4xl">
                      {innings.runs}/{innings.wickets}
                    </p>
                    <p className="mt-0.5 text-sm tabular-nums text-slate-300">
                      {innings.overs} / {match.maxOvers}.0 overs
                    </p>
                  </div>

                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-400">CRR</p>
                    <p className="mt-1 text-xl font-semibold tabular-nums text-emerald-300">
                      {innings.runRate !== null ? innings.runRate.toFixed(2) : '—'}
                    </p>
                  </div>

                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
                      {innings.target !== null ? `Target ${innings.target}` : 'RRR'}
                    </p>
                    <p className="mt-1 text-xl font-semibold tabular-nums text-sky-300">
                      {innings.requiredRunRate !== null ? innings.requiredRunRate.toFixed(2) : '—'}
                    </p>
                  </div>
                </div>
              ) : (
                <p className="mt-4 text-sm text-slate-400">Waiting for first innings…</p>
              )}

              {errorMessage && (
                <p className="mt-4 text-xs text-amber-200">
                  Stream notice: {errorMessage}{' '}
                  <button
                    type="button"
                    onClick={retry}
                    className="underline hover:text-white focus-visible:outline-2 focus-visible:outline-emerald-400"
                  >
                    Reconnect now
                  </button>
                </p>
              )}
            </section>

            <PredictionPanel
              matchId={match.id}
              cycleNumber={match.cycleNumber}
              refreshVersion={predictionRefreshVersion}
            />

            <LeaderboardPanel
              matchId={match.id}
              refreshVersion={leaderboardVersion}
            />

            <ChatPanel
              matchId={match.id}
              syncVersion={chatSyncVersion}
              registerChatListener={registerChatListener}
            />

            <AskMatchPanel matchId={match.id} />

            <section
              aria-labelledby="feed-heading"
              className="rounded-xl border border-slate-800 bg-slate-900/70 p-5 sm:p-6"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 id="feed-heading" className="text-sm font-semibold text-slate-200">
                  Recent Deliveries
                </h2>
                <span className="text-xs text-slate-400">
                  Showing up to latest {recentBalls.length} live ball(s)
                </span>
              </div>

              {recentBalls.length === 0 ? (
                <p className="mt-4 text-sm text-slate-400">
                  Connected and waiting for the next simulated delivery…
                </p>
              ) : (
                <ul className="mt-4 divide-y divide-slate-800" aria-label="Ball-by-ball feed">
                  {recentBalls.map((ball) => (
                    <li key={ball.seq} className="flex items-start gap-3 py-3">
                      <span
                        className={`inline-flex min-w-10 shrink-0 items-center justify-center rounded-md border px-2 py-1 text-xs font-bold ${badgeClass(ball.eventCode, ball.isWicket)}`}
                      >
                        {ball.eventCode}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm text-slate-100">{ball.description}</p>
                        {ball.commentary ? (
                          <p className="mt-1 rounded border border-emerald-500/20 bg-emerald-500/5 px-2 py-1 text-xs text-emerald-200">
                            <span className="mr-1.5 font-semibold text-emerald-300">AI:</span>
                            {ball.commentary}
                          </p>
                        ) : (
                          <p className="mt-0.5 text-[11px] text-slate-500">
                            Play-by-play ·{' '}
                            {commentaryMode === 'disabled'
                              ? 'AI commentary disabled'
                              : commentaryMode === 'unavailable'
                                ? 'AI commentary temporarily unavailable'
                                : 'AI commentary pending'}
                          </p>
                        )}
                        <p className="mt-0.5 text-xs text-slate-400">
                          Cycle #{ball.cycleNumber} · Inn {ball.innings} · {ball.score.runs}/
                          {ball.score.wickets} ({ball.score.overs}) · Seq #{ball.seq}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
