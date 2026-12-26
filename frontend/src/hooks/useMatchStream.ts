import { useCallback, useEffect, useRef, useState } from 'react';
import { CACHE_SOURCE_HEADER, SYNCED_AT_HEADER } from '../lib/pwa';
import {
  applyCommentaryEvent,
  applyIncomingBall,
  buildMatchWebSocketUrl,
  computeReconnectDelayMs,
  computeSnapshotRetryPlan,
  DEFAULT_FEED_LIMIT,
  isFutureCursor,
  mergeRefreshedMatchSnapshot,
  parseServerStreamEvent,
  shouldRefreshPredictionsForBall,
  type StreamReducerState,
} from '../services/websocket';
import type {
  BallEvent,
  ChatStreamEvent,
  ConnectionStatus,
  InningsSummaryStreamEvent,
  MatchSummary,
} from '../types/realtime';

export interface SocketLike {
  readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface UseMatchStreamOptions {
  matchId: string;
  maxFeedSize?: number;
  socketFactory?: (url: string) => SocketLike;
  fetchFn?: typeof fetch;
  /** Optional listener invoked for each live `chat` frame (stored in a ref — never resets WS). */
  onChatEvent?: (event: ChatStreamEvent) => void;
  /** Optional listener invoked for each live `innings.summary` frame (never resets WS). */
  onInningsSummaryEvent?: (event: InningsSummaryStreamEvent) => void;
}

export interface UseMatchStreamResult {
  status: ConnectionStatus;
  match: MatchSummary | null;
  recentBalls: BallEvent[];
  lastAppliedSeq: number;
  /** Highest sequence present on the server at the latest WS `connected` handshake (replay watermark). */
  replayThroughSeq: number;
  leaderboardVersion: number;
  predictionRefreshVersion: number;
  /** Incremented on each WebSocket `connected` event so ChatPanel runs bounded catch-up. */
  chatSyncVersion: number;
  /** Incremented on each WebSocket `connected` event for bounded commentary catch-up. */
  commentarySyncVersion: number;
  /** Incremented on each WebSocket `connected` event for innings summary recovery. */
  summarySyncVersion: number;
  /** Attaches catch-up commentary fetched from REST without altering ball ordering or seq. */
  applyCatchUpCommentaries: (items: ReadonlyArray<{ ballSeq: number; text: string }>) => void;
  /** True when the displayed match summary was served from Service Worker cache. */
  isFromCache: boolean;
  /** ISO timestamp from `X-Krikbuzz-Synced-At` for the latest snapshot sync. */
  snapshotSyncedAt: string | null;
  errorMessage: string | null;
  retry: () => void;
}

interface SnapshotResult {
  match: MatchSummary;
  source: 'network' | 'cache';
  syncedAt: string | null;
}

// Module-scope default factories prevent fresh identities on every render from re-running
// the WebSocket lifecycle useEffect, AND wrap globalThis.fetch so Chrome never throws
// "Illegal invocation" from calling native fetch with a React ref object as `this`.
const defaultSocketFactory = (url: string): SocketLike => new WebSocket(url);
export const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/**
 * Manages the full match streaming lifecycle:
 * 1. Loads an authoritative initial snapshot via `GET /api/matches`.
 * 2. Connects native `WebSocket` using `since=<snapshot.lastSeq>` so zero deliveries committed
 *    between the HTTP snapshot and WS upgrade are lost.
 * 3. Deduplicates deliveries by permanent `seq`, detects gaps without advancing cursor, and
 *    reconnects with bounded exponential backoff + jitter using `lastAppliedSeq`.
 * 4. Uses a `generationRef` guard so stale callbacks from closed sockets (or React StrictMode
 *    double-mounts) never mutate state or leave duplicate sockets/timers alive.
 */
export function useMatchStream({
  matchId,
  maxFeedSize = DEFAULT_FEED_LIMIT,
  socketFactory = defaultSocketFactory,
  fetchFn = defaultFetch,
  onChatEvent,
  onInningsSummaryEvent,
}: UseMatchStreamOptions): UseMatchStreamResult {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [match, setMatch] = useState<MatchSummary | null>(null);
  const [recentBalls, setRecentBalls] = useState<BallEvent[]>([]);
  const [lastAppliedSeq, setLastAppliedSeq] = useState<number>(0);
  const [replayThroughSeq, setReplayThroughSeq] = useState<number>(0);
  const [leaderboardVersion, setLeaderboardVersion] = useState<number>(0);
  const [predictionRefreshVersion, setPredictionRefreshVersion] = useState<number>(0);
  const [chatSyncVersion, setChatSyncVersion] = useState<number>(0);
  const [commentarySyncVersion, setCommentarySyncVersion] = useState<number>(0);
  const [summarySyncVersion, setSummarySyncVersion] = useState<number>(0);
  const [isFromCache, setIsFromCache] = useState<boolean>(false);
  const [snapshotSyncedAt, setSnapshotSyncedAt] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  // Bounded cache handling commentary arriving before/after its corresponding ball delivery.
  const commentaryBySeqRef = useRef<Map<number, string>>(new Map());

  // Store injectable factories & callbacks in refs so inline caller functions never tear down the socket.
  const socketFactoryRef = useRef(socketFactory);
  const fetchFnRef = useRef(fetchFn);
  const onChatEventRef = useRef(onChatEvent);
  const onSummaryEventRef = useRef(onInningsSummaryEvent);
  socketFactoryRef.current = socketFactory;
  fetchFnRef.current = fetchFn;
  onChatEventRef.current = onChatEvent;
  onSummaryEventRef.current = onInningsSummaryEvent;

  const disposedRef = useRef(false);
  const generationRef = useRef(0);
  const socketRef = useRef<SocketLike | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const stableTimerRef = useRef<number | null>(null);
  const snapshotRetryTimerRef = useRef<number | null>(null);
  const inFlightSnapshotRef = useRef<Promise<SnapshotResult | null> | null>(null);
  const isFromCacheRef = useRef(false);
  const attemptRef = useRef(0);
  const snapshotAttemptRef = useRef(0);
  const predictionSyncKeyRef = useRef<string | null>(null);
  const streamStateRef = useRef<StreamReducerState>({
    lastAppliedSeq: 0,
    recentBalls: [],
    latestCycleNumber: null,
    latestInningsNumber: null,
    latestScore: null,
    gapDetected: false,
  });

  const clearTimers = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (stableTimerRef.current !== null) {
      window.clearTimeout(stableTimerRef.current);
      stableTimerRef.current = null;
    }
    if (snapshotRetryTimerRef.current !== null) {
      window.clearTimeout(snapshotRetryTimerRef.current);
      snapshotRetryTimerRef.current = null;
    }
  }, []);

  const closeActiveSocket = useCallback(() => {
    const existing = socketRef.current;
    socketRef.current = null;
    if (existing) {
      existing.onopen = null;
      existing.onmessage = null;
      existing.onerror = null;
      existing.onclose = null;
      try {
        existing.close(1000, 'Client closing');
      } catch {
        // ignore close errors on already disconnected sockets
      }
    }
  }, []);

  const refreshSnapshot = useCallback(
    async (signal: AbortSignal): Promise<SnapshotResult | null> => {
      // Coalesce concurrent callers so only ONE GET /api/matches request is ever in flight.
      if (inFlightSnapshotRef.current) {
        return inFlightSnapshotRef.current;
      }
      const pending = (async (): Promise<SnapshotResult> => {
        // Call via local variable (never `fetchFnRef.current(...)`) so even an injected native
        // `window.fetch` is never invoked with the React ref object as its `this` receiver.
        const runFetch = fetchFnRef.current;
        const res = await runFetch('/api/matches', { signal, cache: 'no-store' });
        if (!res.ok) {
          const errBody = (await res.json().catch(() => null)) as
            | { error?: string; code?: string }
            | null;
          throw new Error(errBody?.error ?? `Failed to load match snapshot (HTTP ${res.status})`);
        }
        const data = (await res.json()) as { matches?: MatchSummary[] };
        const found = data.matches?.find((m) => m.id === matchId) ?? null;
        if (!found) {
          throw new Error(`Match "${matchId}" was not found`);
        }
        const source = res.headers?.get(CACHE_SOURCE_HEADER) === 'cache' ? 'cache' : 'network';
        const syncedAt = res.headers?.get(SYNCED_AT_HEADER) ?? null;
        return { match: found, source, syncedAt };
      })().finally(() => {
        inFlightSnapshotRef.current = null;
      });
      inFlightSnapshotRef.current = pending;
      return pending;
    },
    [matchId],
  );

  const retry = useCallback(() => {
    attemptRef.current = 0;
    snapshotAttemptRef.current = 0;
    setErrorMessage(null);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    disposedRef.current = false;
    const abortController = new AbortController();
    let connectFn: ((since: number, isReconnect: boolean) => void) | null = null;

    const scheduleReconnect = () => {
      if (disposedRef.current) return;
      clearTimers();

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setStatus('offline');
        return;
      }

      setStatus('reconnecting');
      const delay = computeReconnectDelayMs(attemptRef.current);
      attemptRef.current += 1;
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!disposedRef.current && connectFn) {
          connectFn(streamStateRef.current.lastAppliedSeq, true);
        }
      }, delay);
    };

    connectFn = (since: number, isReconnect: boolean) => {
      if (disposedRef.current) return;
      closeActiveSocket();
      clearTimers();

      const gen = generationRef.current + 1;
      generationRef.current = gen;

      setStatus(isReconnect ? 'reconnecting' : 'connecting');

      const wsUrl = buildMatchWebSocketUrl(matchId, since);
      let socket: SocketLike;
      try {
        const createSocket = socketFactoryRef.current;
        socket = createSocket(wsUrl);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to open WebSocket');
        scheduleReconnect();
        return;
      }
      socketRef.current = socket;

      socket.onopen = () => {
        if (disposedRef.current || generationRef.current !== gen) return;
        // Wait for server `connected` frame before marking LIVE so future-cursor checks run first.
        setErrorMessage(null);
      };

      socket.onmessage = (event) => {
        if (disposedRef.current || generationRef.current !== gen) return;
        if (typeof event.data !== 'string') return;
        const msg = parseServerStreamEvent(event.data);
        if (!msg) return;

        if (msg.type === 'error') {
          setErrorMessage(msg.message);
          return;
        }
        if (msg.type === 'leaderboard.updated') {
          // Non-ball invalidation event: never advances lastAppliedSeq or triggers ball gaps.
          setLeaderboardVersion((v) => v + 1);
          return;
        }
        if (msg.type === 'chat') {
          // Chat event is strictly independent of cricket ball sequence cursors.
          onChatEventRef.current?.(msg);
          return;
        }
        if (msg.type === 'innings.summary') {
          // Summary event is strictly independent of cricket ball sequence cursors.
          if (msg.matchId !== matchId) return;
          onSummaryEventRef.current?.(msg);
          return;
        }
        if (msg.type === 'commentary') {
          // Out-of-order commentary never alters ball sequence cursors or triggers /api/matches.
          if (msg.matchId !== matchId) return;
          const updated = applyCommentaryEvent(
            streamStateRef.current.recentBalls,
            commentaryBySeqRef.current,
            msg.ballSeq,
            msg.text,
          );
          if (updated.changed) {
            commentaryBySeqRef.current = updated.commentaryBySeq;
            streamStateRef.current = { ...streamStateRef.current, recentBalls: updated.recentBalls };
            setRecentBalls(updated.recentBalls);
          }
          return;
        }
        if (msg.type === 'connected') {
          // Future-cursor guard: if our local cursor is ahead of PostgreSQL (e.g. stale
          // client state or server rebuild), do NOT silently drop deliveries <= lastAppliedSeq.
          // Resynchronize authoritatively from GET /api/matches and restart WS cleanly.
          if (isFutureCursor(msg.latestSeq, streamStateRef.current.lastAppliedSeq)) {
            closeActiveSocket();
            clearTimers();
            attemptRef.current = 0;
            void refreshSnapshot(abortController.signal)
              .then((freshResult) => {
                if (!freshResult || disposedRef.current || generationRef.current !== gen) return;
                const fresh = freshResult.match;
                isFromCacheRef.current = freshResult.source === 'cache';
                setIsFromCache(freshResult.source === 'cache');
                if (freshResult.syncedAt) setSnapshotSyncedAt(freshResult.syncedAt);
                setMatch(fresh);
                streamStateRef.current = {
                  lastAppliedSeq: fresh.lastSeq,
                  recentBalls: [],
                  latestCycleNumber: fresh.cycleNumber,
                  latestInningsNumber: fresh.currentInnings?.inningsNumber ?? null,
                  latestScore: null,
                  gapDetected: false,
                };
                setLastAppliedSeq(fresh.lastSeq);
                setRecentBalls([]);
                connectFn?.(fresh.lastSeq, true);
              })
              .catch((err) => {
                if (disposedRef.current || abortController.signal.aborted) return;
                setStatus('error');
                setErrorMessage(err instanceof Error ? err.message : 'Unable to resync match');
              });
            return;
          }

          isFromCacheRef.current = false;
          setIsFromCache(false);
          // Any ball <= latestSeq observed at handshake is replay/catch-up, even if sequential.
          setReplayThroughSeq(msg.latestSeq);
          setStatus('live');
          setErrorMessage(null);
          // Refresh authoritative standings, prediction eligibility & chat catch-up on connect/reconnect.
          setLeaderboardVersion((v) => v + 1);
          setPredictionRefreshVersion((v) => v + 1);
          setChatSyncVersion((v) => v + 1);
          setCommentarySyncVersion((v) => v + 1);
          setSummarySyncVersion((v) => v + 1);
          if (stableTimerRef.current === null) {
            stableTimerRef.current = window.setTimeout(() => {
              stableTimerRef.current = null;
              if (!disposedRef.current && generationRef.current === gen) {
                attemptRef.current = 0;
              }
            }, 3_000);
          }
          return;
        }

        const prevCycle = streamStateRef.current.latestCycleNumber;
        const prevInnings = streamStateRef.current.latestInningsNumber;
        const result = applyIncomingBall(streamStateRef.current, msg, maxFeedSize);
        if (result.kind === 'duplicate') {
          return;
        }
        if (result.kind === 'gap') {
          // Do NOT advance lastAppliedSeq past the unresolved gap; reconnect from last contiguous seq.
          streamStateRef.current = result.state;
          closeActiveSocket();
          scheduleReconnect();
          return;
        }

        // Attach cached early commentary if it arrived before the ball frame.
        const cachedComm = commentaryBySeqRef.current.get(msg.seq);
        const enrichedBalls =
          cachedComm && !result.state.recentBalls[0]?.commentary
            ? result.state.recentBalls.map((b) =>
                b.seq === msg.seq ? { ...b, commentary: cachedComm } : b,
              )
            : result.state.recentBalls;
        const enrichedState = { ...result.state, recentBalls: enrichedBalls };

        const transitioned =
          prevCycle !== msg.cycleNumber || prevInnings !== msg.innings;
        streamStateRef.current = enrichedState;
        setLastAppliedSeq(enrichedState.lastAppliedSeq);
        setRecentBalls(enrichedState.recentBalls);
        // Defense-in-depth: also refresh leaderboard on canonical over-completion or cycle
        // transition balls so a missed transient invalidation event never leaves standings stale
        // (never refreshes on every ordinary mid-over delivery).
        if ((msg.isLegal && msg.ballInOver === 6) || prevCycle !== msg.cycleNumber) {
          setLeaderboardVersion((v) => v + 1);
        }
        // Trigger authoritative prediction eligibility refresh whenever a delivery starts a new
        // over (including first-ball wides/no-balls), finishes an over, or switches innings/cycle.
        const predCheck = shouldRefreshPredictionsForBall(predictionSyncKeyRef.current, msg);
        predictionSyncKeyRef.current = predCheck.nextKey;
        if (predCheck.shouldRefresh) {
          setPredictionRefreshVersion((v) => v + 1);
        }
        let looksMatchTerminal = false;
        setMatch((prev) => {
          if (!prev) return prev;
          const prevInn = prev.currentInnings;
          const cycleChanged = prev.cycleNumber !== msg.cycleNumber;
          const inningsChanged = prevInn?.inningsNumber !== msg.innings;
          const effectiveTarget =
            !cycleChanged && !inningsChanged ? (prevInn?.target ?? null) : null;
          if (
            msg.innings === 2 &&
            (msg.score.wickets >= 10 ||
              msg.score.legalBalls >= prev.maxOvers * 6 ||
              (effectiveTarget !== null && msg.score.runs >= effectiveTarget))
          ) {
            looksMatchTerminal = true;
          }
          return {
            ...prev,
            lastSeq: msg.seq,
            cycleNumber: msg.cycleNumber,
            currentInnings: {
              inningsNumber: msg.innings,
              battingTeam:
                !cycleChanged && !inningsChanged && prevInn
                  ? prevInn.battingTeam
                  : (prevInn?.battingTeam ?? prev.teamA.code),
              bowlingTeam:
                !cycleChanged && !inningsChanged && prevInn
                  ? prevInn.bowlingTeam
                  : (prevInn?.bowlingTeam ?? prev.teamB.code),
              runs: msg.score.runs,
              wickets: msg.score.wickets,
              overs: msg.score.overs,
              legalBalls: msg.score.legalBalls,
              remainingLegalBalls: Math.max(0, prev.maxOvers * 6 - msg.score.legalBalls),
              runRate: msg.score.runRate,
              target: effectiveTarget,
              runsRequired:
                effectiveTarget !== null ? Math.max(0, effectiveTarget - msg.score.runs) : null,
              requiredRunRate:
                !cycleChanged && !inningsChanged ? (prevInn?.requiredRunRate ?? null) : null,
              isFreeHit: false,
            },
          };
        });

        // On cycle transition, innings transition, or terminal ball of innings 2, fetch
        // authoritative status (LIVE/COMPLETED), batting team, target, RRR, and result summary.
        if (transitioned || looksMatchTerminal) {
          void refreshSnapshot(abortController.signal)
            .then((freshResult) => {
              if (!freshResult || disposedRef.current || generationRef.current !== gen) return;
              if (freshResult.syncedAt) setSnapshotSyncedAt(freshResult.syncedAt);
              setMatch((current) => mergeRefreshedMatchSnapshot(current, freshResult.match));
            })
            .catch(() => undefined);
        }
      };

      socket.onerror = () => {
        if (disposedRef.current || generationRef.current !== gen) return;
        setErrorMessage('WebSocket connection error');
      };

      socket.onclose = () => {
        if (disposedRef.current || generationRef.current !== gen) return;
        socketRef.current = null;
        scheduleReconnect();
      };
    };

    let loadInitialSnapshot: (() => Promise<void>) | null = null;
    const onOffline = () => {
      if (disposedRef.current) return;
      clearTimers();
      closeActiveSocket();
      setStatus('offline');
    };
    const onOnline = () => {
      if (disposedRef.current) return;
      attemptRef.current = 0;
      snapshotAttemptRef.current = 0;
      if (streamStateRef.current.lastAppliedSeq > 0 && !isFromCacheRef.current && connectFn) {
        connectFn(streamStateRef.current.lastAppliedSeq, true);
      } else if (loadInitialSnapshot) {
        void loadInitialSnapshot();
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    loadInitialSnapshot = async () => {
      if (disposedRef.current || abortController.signal.aborted) return;
      const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

      if (!browserOffline) {
        setStatus(snapshotAttemptRef.current > 0 ? 'reconnecting' : 'connecting');
        setErrorMessage(null);
      }

      try {
        // Always attempt GET /api/matches even when offline so the Service Worker can serve
        // the last saved public match snapshot cleanly without opening a failing WebSocket.
        const snapshotResult = await refreshSnapshot(abortController.signal);
        if (disposedRef.current || abortController.signal.aborted || !snapshotResult) return;

        const { match: snapshot, source, syncedAt } = snapshotResult;
        const cached = source === 'cache';
        isFromCacheRef.current = cached;
        setIsFromCache(cached);
        setSnapshotSyncedAt(syncedAt);
        setMatch(snapshot);
        predictionSyncKeyRef.current = null;
        streamStateRef.current = {
          lastAppliedSeq: snapshot.lastSeq,
          recentBalls: [],
          latestCycleNumber: snapshot.cycleNumber,
          latestInningsNumber: snapshot.currentInnings?.inningsNumber ?? null,
          latestScore: null,
          gapDetected: false,
        };
        setLastAppliedSeq(snapshot.lastSeq);
        setRecentBalls([]);

        if (browserOffline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          setStatus('offline');
          setErrorMessage(null);
          return;
        }

        if (cached) {
          // Backend was unreachable/timed out while browser reports online: never pretend cached data is live.
          const delayMs = computeSnapshotRetryPlan(snapshotAttemptRef.current);
          snapshotAttemptRef.current += 1;
          setStatus('error');
          setErrorMessage(
            `Backend unavailable — showing saved snapshot, retrying in ${Math.round(delayMs / 1000)}s`,
          );
          if (snapshotRetryTimerRef.current !== null) {
            window.clearTimeout(snapshotRetryTimerRef.current);
          }
          snapshotRetryTimerRef.current = window.setTimeout(() => {
            snapshotRetryTimerRef.current = null;
            if (!disposedRef.current && loadInitialSnapshot) {
              void loadInitialSnapshot();
            }
          }, delayMs);
          return;
        }

        // Recovery succeeded from network: reset snapshot backoff counter cleanly.
        snapshotAttemptRef.current = 0;
        connectFn?.(snapshot.lastSeq, false);
      } catch (err) {
        if (disposedRef.current || abortController.signal.aborted) return;
        if (browserOffline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          setStatus('offline');
          setErrorMessage('You are offline and no saved match snapshot is cached yet.');
          return;
        }
        const delayMs = computeSnapshotRetryPlan(snapshotAttemptRef.current);
        snapshotAttemptRef.current += 1;
        setStatus('error');
        setErrorMessage(
          `${err instanceof Error ? err.message : 'Unable to load match data'} — retrying in ${Math.round(delayMs / 1000)}s`,
        );
        // Bounded exponential backoff prevents request storms while backend boots or restarts.
        if (snapshotRetryTimerRef.current !== null) {
          window.clearTimeout(snapshotRetryTimerRef.current);
        }
        snapshotRetryTimerRef.current = window.setTimeout(() => {
          snapshotRetryTimerRef.current = null;
          if (!disposedRef.current && loadInitialSnapshot) {
            void loadInitialSnapshot();
          }
        }, delayMs);
      }
    };

    void loadInitialSnapshot();

    return () => {
      disposedRef.current = true;
      generationRef.current += 1;
      inFlightSnapshotRef.current = null;
      commentaryBySeqRef.current = new Map();
      abortController.abort();
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      clearTimers();
      closeActiveSocket();
    };
  }, [matchId, maxFeedSize, reloadNonce, refreshSnapshot, clearTimers, closeActiveSocket]);

  const applyCatchUpCommentaries = useCallback(
    (items: ReadonlyArray<{ ballSeq: number; text: string }>) => {
      if (items.length === 0) return;
      let balls = streamStateRef.current.recentBalls;
      let map = commentaryBySeqRef.current;
      let anyChanged = false;
      for (const item of items) {
        const res = applyCommentaryEvent(balls, map, item.ballSeq, item.text);
        if (res.changed) {
          balls = res.recentBalls;
          map = res.commentaryBySeq;
          anyChanged = true;
        }
      }
      if (anyChanged) {
        commentaryBySeqRef.current = map;
        streamStateRef.current = { ...streamStateRef.current, recentBalls: balls };
        setRecentBalls(balls);
      }
    },
    [],
  );

  return {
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
  };
}
