import { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyIncomingBall,
  buildMatchWebSocketUrl,
  computeReconnectDelayMs,
  DEFAULT_FEED_LIMIT,
  isFutureCursor,
  mergeRefreshedMatchSnapshot,
  parseServerStreamEvent,
  type StreamReducerState,
} from '../services/websocket';
import type { BallEvent, ConnectionStatus, MatchSummary } from '../types/realtime';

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
}

export interface UseMatchStreamResult {
  status: ConnectionStatus;
  match: MatchSummary | null;
  recentBalls: BallEvent[];
  lastAppliedSeq: number;
  leaderboardVersion: number;
  errorMessage: string | null;
  retry: () => void;
}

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
  socketFactory = (url) => new WebSocket(url),
  fetchFn = fetch,
}: UseMatchStreamOptions): UseMatchStreamResult {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [match, setMatch] = useState<MatchSummary | null>(null);
  const [recentBalls, setRecentBalls] = useState<BallEvent[]>([]);
  const [lastAppliedSeq, setLastAppliedSeq] = useState<number>(0);
  const [leaderboardVersion, setLeaderboardVersion] = useState<number>(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const disposedRef = useRef(false);
  const generationRef = useRef(0);
  const socketRef = useRef<SocketLike | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const stableTimerRef = useRef<number | null>(null);
  const attemptRef = useRef(0);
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
    async (signal: AbortSignal): Promise<MatchSummary | null> => {
      const res = await fetchFn('/api/matches', { signal, cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Failed to load match snapshot (HTTP ${res.status})`);
      }
      const data = (await res.json()) as { matches?: MatchSummary[] };
      const found = data.matches?.find((m) => m.id === matchId) ?? null;
      if (!found) {
        throw new Error(`Match "${matchId}" was not found`);
      }
      return found;
    },
    [fetchFn, matchId],
  );

  const retry = useCallback(() => {
    attemptRef.current = 0;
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
        socket = socketFactory(wsUrl);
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
        if (msg.type === 'connected') {
          // Future-cursor guard: if our local cursor is ahead of PostgreSQL (e.g. stale
          // client state or server rebuild), do NOT silently drop deliveries <= lastAppliedSeq.
          // Resynchronize authoritatively from GET /api/matches and restart WS cleanly.
          if (isFutureCursor(msg.latestSeq, streamStateRef.current.lastAppliedSeq)) {
            closeActiveSocket();
            clearTimers();
            attemptRef.current = 0;
            void refreshSnapshot(abortController.signal)
              .then((fresh) => {
                if (!fresh || disposedRef.current || generationRef.current !== gen) return;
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

          setStatus('live');
          setErrorMessage(null);
          // Refresh authoritative leaderboard whenever connection establishes/reconnects.
          setLeaderboardVersion((v) => v + 1);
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

        const transitioned =
          prevCycle !== msg.cycleNumber || prevInnings !== msg.innings;
        streamStateRef.current = result.state;
        setLastAppliedSeq(result.state.lastAppliedSeq);
        setRecentBalls(result.state.recentBalls);
        // Defense-in-depth: also refresh leaderboard on canonical over-completion or cycle
        // transition balls so a missed transient invalidation event never leaves standings stale
        // (never refreshes on every ordinary mid-over delivery).
        if ((msg.isLegal && msg.ballInOver === 6) || prevCycle !== msg.cycleNumber) {
          setLeaderboardVersion((v) => v + 1);
        }
        setMatch((prev) => {
          if (!prev) return prev;
          const prevInn = prev.currentInnings;
          const cycleChanged = prev.cycleNumber !== msg.cycleNumber;
          const inningsChanged = prevInn?.inningsNumber !== msg.innings;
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
              runRate: msg.score.runRate,
              target: !cycleChanged && !inningsChanged ? (prevInn?.target ?? null) : null,
              requiredRunRate:
                !cycleChanged && !inningsChanged ? (prevInn?.requiredRunRate ?? null) : null,
              isFreeHit: false,
            },
          };
        });

        // On cycle or innings transition, fetch authoritative batting team, target, and RRR.
        if (transitioned) {
          void refreshSnapshot(abortController.signal)
            .then((fresh) => {
              if (!fresh || disposedRef.current || generationRef.current !== gen) return;
              setMatch((current) => mergeRefreshedMatchSnapshot(current, fresh));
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

    const onOffline = () => {
      if (disposedRef.current) return;
      clearTimers();
      closeActiveSocket();
      setStatus('offline');
    };
    const onOnline = () => {
      if (disposedRef.current) return;
      attemptRef.current = 0;
      if (connectFn) {
        connectFn(streamStateRef.current.lastAppliedSeq, true);
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    void (async () => {
      setStatus('connecting');
      setErrorMessage(null);
      try {
        const snapshot = await refreshSnapshot(abortController.signal);
        if (disposedRef.current || !snapshot) return;

        setMatch(snapshot);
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

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setStatus('offline');
          return;
        }
        connectFn(snapshot.lastSeq, false);
      } catch (err) {
        if (disposedRef.current || abortController.signal.aborted) return;
        setStatus('error');
        setErrorMessage(err instanceof Error ? err.message : 'Unable to load match data');
      }
    })();

    return () => {
      disposedRef.current = true;
      generationRef.current += 1;
      abortController.abort();
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      clearTimers();
      closeActiveSocket();
    };
  }, [matchId, maxFeedSize, reloadNonce, refreshSnapshot, socketFactory, clearTimers, closeActiveSocket]);

  return {
    status,
    match,
    recentBalls,
    lastAppliedSeq,
    leaderboardVersion,
    errorMessage,
    retry,
  };
}
