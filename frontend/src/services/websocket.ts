import type {
  BallEvent,
  ConnectedEvent,
  LeaderboardUpdatedEvent,
  ServerStreamEvent,
  WsErrorEvent,
} from '../types/realtime';

export const DEFAULT_BACKOFF_BASE_MS = 500;
export const DEFAULT_BACKOFF_MAX_MS = 10_000;
export const DEFAULT_FEED_LIMIT = 60;

/**
 * Builds a relative same-origin WebSocket URL (`ws:` on HTTP, `wss:` on HTTPS) so the same
 * frontend build works seamlessly behind the Vite dev proxy AND production EC2 Nginx.
 */
export function buildMatchWebSocketUrl(
  matchId: string,
  since: number | null,
  locationObj: Pick<Location, 'protocol' | 'host'> = window.location,
): string {
  const wsProtocol = locationObj.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams();
  params.set('matchId', matchId);
  if (since !== null && Number.isSafeInteger(since) && since >= 0) {
    params.set('since', String(since));
  }
  return `${wsProtocol}//${locationObj.host}/ws?${params.toString()}`;
}

/**
 * Computes bounded exponential backoff with small jitter to avoid thundering-herd reconnects.
 */
export function computeReconnectDelayMs(
  attempt: number,
  random: () => number = Math.random,
  baseMs: number = DEFAULT_BACKOFF_BASE_MS,
  maxMs: number = DEFAULT_BACKOFF_MAX_MS,
): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const jitterFactor = 0.8 + random() * 0.4; // +/- 20% jitter
  return Math.min(maxMs, Math.round(exp * jitterFactor));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Strictly validates inbound WebSocket JSON frames at runtime so malformed payloads
 * never corrupt displayed scoreboard state.
 */
export function parseServerStreamEvent(raw: string): ServerStreamEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed) || typeof parsed.type !== 'string') {
    return null;
  }

  if (parsed.type === 'connected') {
    if (
      typeof parsed.matchId !== 'string' ||
      typeof parsed.latestSeq !== 'number' ||
      !Number.isSafeInteger(parsed.latestSeq) ||
      (parsed.replayFrom !== null &&
        (typeof parsed.replayFrom !== 'number' || !Number.isSafeInteger(parsed.replayFrom)))
    ) {
      return null;
    }
    return parsed as unknown as ConnectedEvent;
  }

  if (parsed.type === 'error') {
    if (typeof parsed.code !== 'string' || typeof parsed.message !== 'string') {
      return null;
    }
    return parsed as unknown as WsErrorEvent;
  }

  if (parsed.type === 'leaderboard.updated') {
    if (
      typeof parsed.matchId !== 'string' ||
      typeof parsed.cycleNumber !== 'number' ||
      !Number.isSafeInteger(parsed.cycleNumber) ||
      typeof parsed.innings !== 'number' ||
      typeof parsed.over !== 'number' ||
      typeof parsed.settledThroughSeq !== 'number' ||
      !Number.isSafeInteger(parsed.settledThroughSeq)
    ) {
      return null;
    }
    return parsed as unknown as LeaderboardUpdatedEvent;
  }

  if (parsed.type === 'ball') {
    const score = parsed.score;
    if (
      typeof parsed.seq !== 'number' ||
      !Number.isSafeInteger(parsed.seq) ||
      parsed.seq < 1 ||
      typeof parsed.matchId !== 'string' ||
      typeof parsed.cycleNumber !== 'number' ||
      typeof parsed.innings !== 'number' ||
      typeof parsed.over !== 'number' ||
      typeof parsed.description !== 'string' ||
      typeof parsed.eventCode !== 'string' ||
      !isObject(score) ||
      typeof score.runs !== 'number' ||
      typeof score.wickets !== 'number' ||
      typeof score.overs !== 'string' ||
      typeof score.legalBalls !== 'number'
    ) {
      return null;
    }
    return parsed as unknown as BallEvent;
  }

  return null;
}

export interface StreamReducerState {
  lastAppliedSeq: number;
  recentBalls: BallEvent[];
  latestCycleNumber: number | null;
  latestInningsNumber: number | null;
  latestScore: BallEvent['score'] | null;
  gapDetected: boolean;
}

export type ApplyBallOutcome =
  | { kind: 'applied'; state: StreamReducerState }
  | { kind: 'duplicate'; state: StreamReducerState }
  | { kind: 'gap'; expectedSeq: number; receivedSeq: number; state: StreamReducerState };

/**
 * Pure sequence-aware delivery reducer:
 * - Drops duplicates (`seq <= lastAppliedSeq`).
 * - Detects sequence gaps (`seq > lastAppliedSeq + 1`) WITHOUT advancing `lastAppliedSeq`.
 * - Keeps `recentBalls` strictly bounded (newest first) so React never accumulates full history.
 */
export function applyIncomingBall(
  state: StreamReducerState,
  ball: BallEvent,
  maxFeedSize: number = DEFAULT_FEED_LIMIT,
): ApplyBallOutcome {
  if (ball.seq <= state.lastAppliedSeq) {
    return { kind: 'duplicate', state };
  }
  if (ball.seq > state.lastAppliedSeq + 1) {
    return {
      kind: 'gap',
      expectedSeq: state.lastAppliedSeq + 1,
      receivedSeq: ball.seq,
      state: { ...state, gapDetected: true },
    };
  }

  const nextRecent = [ball, ...state.recentBalls].slice(0, maxFeedSize);
  return {
    kind: 'applied',
    state: {
      lastAppliedSeq: ball.seq,
      recentBalls: nextRecent,
      latestCycleNumber: ball.cycleNumber,
      latestInningsNumber: ball.innings,
      latestScore: ball.score,
      gapDetected: false,
    },
  };
}

/**
 * Returns true when the server's authoritative `connected.latestSeq` is strictly behind
 * the client's local `lastAppliedSeq`, indicating a stale/future cursor that must resync.
 */
export function isFutureCursor(connectedLatestSeq: number, lastAppliedSeq: number): boolean {
  return connectedLatestSeq < lastAppliedSeq;
}

/**
 * Safely merges a delayed HTTP match snapshot into live React state without ever rolling back
 * a newer cycle, innings, or delivery sequence received over WebSocket while in flight.
 */
export function mergeRefreshedMatchSnapshot(
  current: import('../types/realtime').MatchSummary | null,
  fresh: import('../types/realtime').MatchSummary,
): import('../types/realtime').MatchSummary {
  if (!current) return fresh;
  if (
    fresh.cycleNumber < current.cycleNumber ||
    (fresh.cycleNumber === current.cycleNumber &&
      (fresh.currentInnings?.inningsNumber ?? 0) < (current.currentInnings?.inningsNumber ?? 0))
  ) {
    return current;
  }
  if (current.lastSeq > fresh.lastSeq) {
    const sameContext =
      current.cycleNumber === fresh.cycleNumber &&
      current.currentInnings?.inningsNumber === fresh.currentInnings?.inningsNumber;
    return {
      ...current,
      teamA: fresh.teamA,
      teamB: fresh.teamB,
      currentInnings:
        current.currentInnings && fresh.currentInnings && sameContext
          ? {
              ...current.currentInnings,
              battingTeam: fresh.currentInnings.battingTeam,
              bowlingTeam: fresh.currentInnings.bowlingTeam,
              target: fresh.currentInnings.target,
              requiredRunRate: fresh.currentInnings.requiredRunRate,
            }
          : current.currentInnings,
    };
  }
  return fresh;
}
