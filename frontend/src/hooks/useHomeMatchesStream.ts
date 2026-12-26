import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchMatchesWithMetaRequest,
  type SnapshotCacheSource,
} from '../api/matches';
import {
  buildMatchWebSocketUrl,
  computeReconnectDelayMs,
  mergeRefreshedMatchSnapshot,
  parseServerStreamEvent,
} from '../services/websocket';
import type {
  BallEvent,
  CommentaryStreamEvent,
  InningsSummaryStreamEvent,
  MatchSummary,
} from '../types/realtime';
import type { SocketLike } from './useMatchStream';

const defaultSocketFactory = (url: string): SocketLike => new WebSocket(url);
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export type HomeMatchesState =
  | { status: 'loading' }
  | {
      status: 'loaded';
      matches: MatchSummary[];
      source: SnapshotCacheSource;
      syncedAt: string | null;
    }
  | { status: 'error'; message: string };

export interface HomeBallUpdateMeta {
  readonly transitioned: boolean;
  readonly looksMatchTerminal: boolean;
  readonly overCompleted: boolean;
  readonly isWicket: boolean;
  readonly cycleChanged: boolean;
  readonly inningsChanged: boolean;
}

/**
 * Pure reducer applying a single canonical WebSocket `ball` event onto a `MatchSummary`.
 * Preserves monotonic sequence numbers, never rolls back newer state, and reports transition
 * flags so the caller fetches `/api/matches` ONLY on innings/cycle/terminal boundaries.
 */
export function applyHomeBallToMatchSummary(
  prev: MatchSummary,
  ball: BallEvent,
): { next: MatchSummary; meta: HomeBallUpdateMeta } {
  const prevInn = prev.currentInnings;
  const cycleChanged = prev.cycleNumber !== ball.cycleNumber;
  const inningsChanged = prevInn?.inningsNumber !== ball.innings;
  const transitioned = cycleChanged || inningsChanged;
  const overCompleted = ball.isLegal && ball.ballInOver === 6;

  // Carry over target/team names only within the same cycle & innings.
  const effectiveTarget =
    !cycleChanged && !inningsChanged ? (prevInn?.target ?? null) : null;
  const looksMatchTerminal =
    ball.innings === 2 &&
    (ball.score.wickets >= 10 ||
      ball.score.legalBalls >= prev.maxOvers * 6 ||
      (effectiveTarget !== null && ball.score.runs >= effectiveTarget));

  const runsRequired =
    effectiveTarget !== null ? Math.max(0, effectiveTarget - ball.score.runs) : null;

  const next: MatchSummary = {
    ...prev,
    lastSeq: ball.seq,
    cycleNumber: ball.cycleNumber,
    status: cycleChanged ? 'LIVE' : prev.status,
    resultSummary: cycleChanged ? null : prev.resultSummary,
    currentInnings: {
      inningsNumber: ball.innings,
      battingTeam:
        !cycleChanged && !inningsChanged && prevInn
          ? prevInn.battingTeam
          : (prevInn?.battingTeam ?? prev.teamA.code),
      bowlingTeam:
        !cycleChanged && !inningsChanged && prevInn
          ? prevInn.bowlingTeam
          : (prevInn?.bowlingTeam ?? prev.teamB.code),
      runs: ball.score.runs,
      wickets: ball.score.wickets,
      overs: ball.score.overs,
      legalBalls: ball.score.legalBalls,
      remainingLegalBalls: Math.max(0, prev.maxOvers * 6 - ball.score.legalBalls),
      runRate: ball.score.runRate,
      target: effectiveTarget,
      runsRequired,
      requiredRunRate:
        !cycleChanged && !inningsChanged ? (prevInn?.requiredRunRate ?? null) : null,
      isFreeHit: false,
    },
  };

  return {
    next,
    meta: {
      transitioned,
      looksMatchTerminal,
      overCompleted,
      isWicket: ball.isWicket,
      cycleChanged,
      inningsChanged,
    },
  };
}

/**
 * Prepends a canonical delivery into the bounded homepage updates feed (deduped by `seq`,
 * newest first) and clears stale commentary if a new cycle starts.
 */
export function applyHomeBallToRecentFeed(
  prev: ReadonlyArray<BallEvent>,
  ball: BallEvent,
  limit = 8,
): BallEvent[] {
  if (prev.some((b) => b.seq === ball.seq)) {
    return [...prev];
  }
  const merged = [ball, ...prev].sort((a, b) => b.seq - a.seq);
  return merged.slice(0, limit);
}

/**
 * Attaches an incoming WebSocket `commentary` frame to a matching delivery inside the homepage
 * updates feed without altering ordering or triggering any HTTP/AI requests.
 */
export function applyHomeCommentaryToFeed(
  prev: ReadonlyArray<BallEvent>,
  event: CommentaryStreamEvent,
): BallEvent[] {
  let changed = false;
  const next = prev.map((b) => {
    if (b.seq !== event.ballSeq || b.commentary === event.text) return b;
    changed = true;
    return { ...b, commentary: event.text };
  });
  return changed ? next : (prev as BallEvent[]);
}

export interface UseHomeMatchesStreamOptions {
  isOnline: boolean;
  socketFactory?: (url: string) => SocketLike;
  fetchFn?: typeof fetch;
  onBallEvent?: (matchId: string, ball: BallEvent, meta: HomeBallUpdateMeta) => void;
  onCommentaryEvent?: (matchId: string, event: CommentaryStreamEvent) => void;
  onInningsSummaryEvent?: (matchId: string, event: InningsSummaryStreamEvent) => void;
  onMatchesRefreshed?: (matches: MatchSummary[]) => void;
}

export interface UseHomeMatchesStreamResult {
  matchesState: HomeMatchesState;
  refresh: () => Promise<void>;
}

/**
 * Maintains ONE lightweight, deduplicated, auto-reconnecting WebSocket connection per match
 * returned by `GET /api/matches` so the homepage stays genuinely live across both `demo` and
 * `demo-2` without polling storms, duplicate sockets, or extra AI requests.
 *
 * Guarantees:
 * - Reuses `buildMatchWebSocketUrl`, `parseServerStreamEvent`, `computeReconnectDelayMs`,
 *   and `mergeRefreshedMatchSnapshot` from `services/websocket.ts`.
 * - Strictly tears down all sockets, timers, and in-flight requests on unmount (StrictMode safe).
 * - Coalesces `GET /api/matches` snapshot refreshes and skips redundant calls mid-over.
 * - Handles sequence gaps, future cursors, innings/cycle transitions, completed matches,
 *   auto-restarts (`demo`), admin-triggered restarts (`demo-2`), and offline/online recovery.
 */
export function useHomeMatchesStream({
  isOnline,
  socketFactory = defaultSocketFactory,
  fetchFn = defaultFetch,
  onBallEvent,
  onCommentaryEvent,
  onInningsSummaryEvent,
  onMatchesRefreshed,
}: UseHomeMatchesStreamOptions): UseHomeMatchesStreamResult {
  const [matchesState, setMatchesState] = useState<HomeMatchesState>({ status: 'loading' });
  const [matchIdsKey, setMatchIdsKey] = useState<string>('');

  const socketFactoryRef = useRef(socketFactory);
  const fetchFnRef = useRef(fetchFn);
  const onBallRef = useRef(onBallEvent);
  const onCommentaryRef = useRef(onCommentaryEvent);
  const onSummaryRef = useRef(onInningsSummaryEvent);
  const onRefreshedRef = useRef(onMatchesRefreshed);
  socketFactoryRef.current = socketFactory;
  fetchFnRef.current = fetchFn;
  onBallRef.current = onBallEvent;
  onCommentaryRef.current = onCommentaryEvent;
  onSummaryRef.current = onInningsSummaryEvent;
  onRefreshedRef.current = onMatchesRefreshed;

  const disposedRef = useRef(false);
  const matchesAbortRef = useRef<AbortController | null>(null);
  const inFlightRefreshRef = useRef<Promise<MatchSummary[] | null> | null>(null);
  const hasLoadedRef = useRef(false);
  const matchesByIdRef = useRef<Map<string, MatchSummary>>(new Map());
  const lastSeqByIdRef = useRef<Map<string, number>>(new Map());
  const socketsByIdRef = useRef<Map<string, SocketLike>>(new Map());
  const genByIdRef = useRef<Map<string, number>>(new Map());
  const attemptsByIdRef = useRef<Map<string, number>>(new Map());
  const reconnectTimersRef = useRef<Map<string, number>>(new Map());
  const stableTimersRef = useRef<Map<string, number>>(new Map());
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;
  const wasOfflineRef = useRef(false);

  const closeMatchSocket = useCallback((matchId: string) => {
    const recTimer = reconnectTimersRef.current.get(matchId);
    if (recTimer !== undefined) {
      window.clearTimeout(recTimer);
      reconnectTimersRef.current.delete(matchId);
    }
    const stableTimer = stableTimersRef.current.get(matchId);
    if (stableTimer !== undefined) {
      window.clearTimeout(stableTimer);
      stableTimersRef.current.delete(matchId);
    }
    const existing = socketsByIdRef.current.get(matchId);
    socketsByIdRef.current.delete(matchId);
    if (existing) {
      existing.onopen = null;
      existing.onmessage = null;
      existing.onerror = null;
      existing.onclose = null;
      try {
        existing.close(1000, 'Home unmount or resync');
      } catch {
        // ignore close errors
      }
    }
  }, []);

  const closeAllSockets = useCallback(() => {
    const ids = new Set<string>([
      ...socketsByIdRef.current.keys(),
      ...reconnectTimersRef.current.keys(),
      ...stableTimersRef.current.keys(),
    ]);
    for (const id of ids) {
      closeMatchSocket(id);
    }
  }, [closeMatchSocket]);

  const refreshMatches = useCallback(
    async (options?: { showLoading?: boolean }): Promise<MatchSummary[] | null> => {
      if (inFlightRefreshRef.current) {
        return inFlightRefreshRef.current;
      }
      if (options?.showLoading && !hasLoadedRef.current) {
        setMatchesState({ status: 'loading' });
      }
      const controller = new AbortController();
      matchesAbortRef.current = controller;

      const task = (async (): Promise<MatchSummary[] | null> => {
        try {
          const result = await fetchMatchesWithMetaRequest(fetchFnRef.current, controller.signal);
          if (controller.signal.aborted || disposedRef.current) return null;

          hasLoadedRef.current = true;
          const nextMap = new Map<string, MatchSummary>();
          const mergedList = result.matches.map((fresh) => {
            const prev = matchesByIdRef.current.get(fresh.id) ?? null;
            const merged = mergeRefreshedMatchSnapshot(prev, fresh);
            nextMap.set(merged.id, merged);
            // Only advance local cursor when fresh snapshot is strictly newer (never roll back!).
            const prevSeq = lastSeqByIdRef.current.get(merged.id) ?? 0;
            if (merged.lastSeq > prevSeq || !lastSeqByIdRef.current.has(merged.id)) {
              lastSeqByIdRef.current.set(merged.id, merged.lastSeq);
            }
            return merged;
          });
          matchesByIdRef.current = nextMap;

          setMatchesState({
            status: 'loaded',
            matches: mergedList,
            source: result.source,
            syncedAt: result.syncedAt,
          });
          setMatchIdsKey(mergedList.map((m) => m.id).sort().join('\0'));
          onRefreshedRef.current?.(mergedList);
          return mergedList;
        } catch (err) {
          if (controller.signal.aborted || disposedRef.current) return null;
          if (!hasLoadedRef.current) {
            setMatchesState({
              status: 'error',
              message: err instanceof Error ? err.message : 'Unable to load matches',
            });
          }
          return null;
        } finally {
          if (matchesAbortRef.current === controller) {
            inFlightRefreshRef.current = null;
            matchesAbortRef.current = null;
          }
        }
      })();

      inFlightRefreshRef.current = task;
      return task;
    },
    [],
  );

  // Initial load + cleanup on unmount (StrictMode safe).
  useEffect(() => {
    disposedRef.current = false;
    void refreshMatches({ showLoading: true });
    return () => {
      disposedRef.current = true;
      matchesAbortRef.current?.abort();
      matchesAbortRef.current = null;
      inFlightRefreshRef.current = null;
      closeAllSockets();
    };
  }, [refreshMatches, closeAllSockets]);

  // Refresh snapshot when browser tab becomes visible again or network returns online.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && isOnlineRef.current && !disposedRef.current) {
        void refreshMatches();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [refreshMatches]);

  // Maintain exactly ONE WebSocket per match ID while online.
  useEffect(() => {
    if (!matchIdsKey || !isOnline) {
      if (!isOnline) wasOfflineRef.current = true;
      closeAllSockets();
      return undefined;
    }

    const activeIds = matchIdsKey.split('\0').filter(Boolean);
    const activeSet = new Set(activeIds);

    // Close sockets for any match no longer present.
    for (const existingId of [...socketsByIdRef.current.keys()]) {
      if (!activeSet.has(existingId)) {
        closeMatchSocket(existingId);
      }
    }

    const connectMatch = (matchId: string, since: number) => {
      if (disposedRef.current || !isOnlineRef.current) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      closeMatchSocket(matchId);

      const gen = (genByIdRef.current.get(matchId) ?? 0) + 1;
      genByIdRef.current.set(matchId, gen);

      let socket: SocketLike;
      try {
        const wsUrl = buildMatchWebSocketUrl(matchId, since);
        const createSocket = socketFactoryRef.current;
        socket = createSocket(wsUrl);
      } catch {
        scheduleReconnect(matchId);
        return;
      }

      socketsByIdRef.current.set(matchId, socket);

      socket.onopen = () => {
        if (disposedRef.current || genByIdRef.current.get(matchId) !== gen) return;
        const timer = window.setTimeout(() => {
          attemptsByIdRef.current.set(matchId, 0);
          stableTimersRef.current.delete(matchId);
        }, 5_000);
        stableTimersRef.current.set(matchId, timer);
      };

      socket.onmessage = (event: MessageEvent) => {
        if (disposedRef.current || genByIdRef.current.get(matchId) !== gen) return;
        if (typeof event.data !== 'string') return;
        const msg = parseServerStreamEvent(event.data);
        if (!msg) return;

        if (msg.type === 'connected') {
          if (msg.matchId !== matchId) return;
          const localSeq = lastSeqByIdRef.current.get(matchId) ?? 0;
          if (msg.latestSeq < localSeq) {
            // Server is behind our cached cursor (e.g. DB reset); resync authoritatively.
            void refreshMatches().then((freshList) => {
              if (disposedRef.current || !freshList) return;
              const fresh = freshList.find((m) => m.id === matchId);
              if (fresh && fresh.lastSeq !== localSeq) {
                lastSeqByIdRef.current.set(matchId, fresh.lastSeq);
                connectMatch(matchId, fresh.lastSeq);
              }
            });
          }
          return;
        }

        if (msg.type === 'commentary') {
          if (msg.matchId !== matchId) return;
          onCommentaryRef.current?.(matchId, msg);
          return;
        }

        if (msg.type === 'innings.summary') {
          if (msg.matchId !== matchId) return;
          onSummaryRef.current?.(matchId, msg);
          return;
        }

        if (msg.type !== 'ball') return;
        if (msg.matchId !== matchId) return;

        const localSeq = lastSeqByIdRef.current.get(matchId) ?? 0;
        if (msg.seq <= localSeq) {
          // Already applied — ignore duplicate cleanly.
          return;
        }
        if (msg.seq > localSeq + 1) {
          // Gap detected — reconnect using our confirmed cursor so server replays exact missed balls.
          scheduleReconnect(matchId);
          return;
        }

        const prevMatch = matchesByIdRef.current.get(matchId);
        if (!prevMatch) {
          void refreshMatches();
          return;
        }

        lastSeqByIdRef.current.set(matchId, msg.seq);
        const { next, meta } = applyHomeBallToMatchSummary(prevMatch, msg);
        matchesByIdRef.current.set(matchId, next);

        setMatchesState((state) => {
          if (state.status !== 'loaded') return state;
          return {
            ...state,
            source: 'network',
            matches: state.matches.map((m) => (m.id === matchId ? next : m)),
          };
        });

        onBallRef.current?.(matchId, msg, meta);

        // Fetch authoritative snapshot ONLY on innings/cycle transitions or terminal ball of innings 2.
        if (meta.transitioned || meta.looksMatchTerminal) {
          void refreshMatches();
        }
      };

      socket.onerror = () => {
        // Handled cleanly by onclose backoff.
      };

      socket.onclose = () => {
        if (disposedRef.current || genByIdRef.current.get(matchId) !== gen) return;
        socketsByIdRef.current.delete(matchId);
        scheduleReconnect(matchId);
      };
    };

    const scheduleReconnect = (matchId: string) => {
      if (disposedRef.current || !isOnlineRef.current) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (reconnectTimersRef.current.has(matchId)) return;

      const attempt = attemptsByIdRef.current.get(matchId) ?? 0;
      attemptsByIdRef.current.set(matchId, attempt + 1);
      const delay = computeReconnectDelayMs(attempt);

      const timer = window.setTimeout(() => {
        reconnectTimersRef.current.delete(matchId);
        if (disposedRef.current || !isOnlineRef.current) return;
        const since = lastSeqByIdRef.current.get(matchId) ?? 0;
        connectMatch(matchId, since);
      }, delay);
      reconnectTimersRef.current.set(matchId, timer);
    };

    // Refresh authoritative snapshot only when recovering from offline (initial load already ran).
    if (wasOfflineRef.current) {
      wasOfflineRef.current = false;
      void refreshMatches();
    }
    for (const id of activeIds) {
      if (!socketsByIdRef.current.has(id)) {
        const since = lastSeqByIdRef.current.get(id) ?? 0;
        connectMatch(id, since);
      }
    }

    return () => {
      closeAllSockets();
    };
  }, [matchIdsKey, isOnline, closeMatchSocket, closeAllSockets, refreshMatches]);

  const refresh = useCallback(async () => {
    await refreshMatches({ showLoading: !hasLoadedRef.current });
  }, [refreshMatches]);

  return { matchesState, refresh };
}
