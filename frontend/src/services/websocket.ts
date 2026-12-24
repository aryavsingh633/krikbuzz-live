import type {
  BallEvent,
  ChatMessageDto,
  ChatStreamEvent,
  CommentaryStreamEvent,
  ConnectedEvent,
  InningsSummaryStreamEvent,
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

  if (parsed.type === 'chat') {
    const msg = parsed.message;
    if (
      typeof parsed.matchId !== 'string' ||
      !isObject(msg) ||
      typeof msg.id !== 'string' ||
      msg.id.length === 0 ||
      typeof msg.authorName !== 'string' ||
      typeof msg.text !== 'string' ||
      typeof msg.createdAt !== 'string' ||
      Number.isNaN(Date.parse(msg.createdAt))
    ) {
      return null;
    }
    return parsed as unknown as ChatStreamEvent;
  }

  if (parsed.type === 'commentary') {
    if (
      typeof parsed.matchId !== 'string' ||
      typeof parsed.ballSeq !== 'number' ||
      !Number.isSafeInteger(parsed.ballSeq) ||
      parsed.ballSeq < 1 ||
      typeof parsed.text !== 'string' ||
      parsed.text.trim().length === 0
    ) {
      return null;
    }
    return parsed as unknown as CommentaryStreamEvent;
  }

  if (parsed.type === 'innings.summary') {
    const s = parsed.summary;
    if (
      typeof parsed.matchId !== 'string' ||
      typeof parsed.cycleNumber !== 'number' ||
      !Number.isSafeInteger(parsed.cycleNumber) ||
      parsed.cycleNumber < 1 ||
      (parsed.inningsNumber !== 1 && parsed.inningsNumber !== 2) ||
      typeof parsed.terminalSeq !== 'number' ||
      !Number.isSafeInteger(parsed.terminalSeq) ||
      parsed.terminalSeq < 1 ||
      !isObject(s) ||
      typeof s.id !== 'string' ||
      typeof s.inningsId !== 'string' ||
      !Array.isArray(s.highlights) ||
      s.highlights.length !== 3 ||
      !isObject(s.snapshot)
    ) {
      return null;
    }
    return parsed as unknown as InningsSummaryStreamEvent;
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

/**
 * Computes a stable key representing the prediction-relevant window boundary of a canonical
 * committed delivery (`cycleNumber`, `innings`, `over`, and whether it is the over-opening
 * delivery or the 6th legal ball completing the over).
 *
 * Why NOT `legalBalls` or formatted `overs` alone?
 * A wide or no-ball as the FIRST delivery of an over keeps `legalBalls` unchanged, yet it
 * IMMEDIATELY locks the over and opens the next upcoming over under ADR-20. Because `ball.over`
 * and `ball.deliveryIndexInOver === 1` DO advance on wides and no-balls, keying off those
 * fields guarantees instant prediction-panel synchronization without polling on every ball.
 */
export function getPredictionSyncKey(ball: Pick<BallEvent, 'cycleNumber' | 'innings' | 'over' | 'deliveryIndexInOver' | 'isLegal' | 'ballInOver'>): string {
  const phase =
    ball.deliveryIndexInOver === 1
      ? 'start'
      : ball.isLegal && ball.ballInOver === 6
        ? 'end'
        : 'mid';
  return `${ball.cycleNumber}:${ball.innings}:${ball.over}:${phase}`;
}

/**
 * Returns true when an incoming delivery crosses a prediction eligibility or settlement
 * boundary relative to the last processed key (over start incl. wide/no-ball, over completion,
 * innings change, or cycle change). Avoids redundant GET /predictions/me calls mid-over.
 */
export function shouldRefreshPredictionsForBall(
  prevKey: string | null,
  ball: Pick<BallEvent, 'cycleNumber' | 'innings' | 'over' | 'deliveryIndexInOver' | 'isLegal' | 'ballInOver'>,
): { shouldRefresh: boolean; nextKey: string } {
  const nextKey = getPredictionSyncKey(ball);
  if (prevKey === null) {
    return { shouldRefresh: true, nextKey };
  }
  if (nextKey === prevKey) {
    return { shouldRefresh: false, nextKey };
  }
  const [prevCycle, prevInn, prevOver] = prevKey.split(':');
  const contextChanged =
    prevCycle !== String(ball.cycleNumber) ||
    prevInn !== String(ball.innings) ||
    prevOver !== String(ball.over);
  const boundaryHit =
    ball.deliveryIndexInOver === 1 || (ball.isLegal && ball.ballInOver === 6);
  return { shouldRefresh: contextChanged || boundaryHit, nextKey };
}

/**
 * Computes bounded retry counts and exponential backoff delays for failed HTTP snapshot
 * fetches (e.g. backend still booting on cold start or temporarily restarting).
 * Keeps retries sparse (~3-5 requests over 10s instead of tight loops!).
 */
export function computeSnapshotRetryPlan(
  attempt: number,
  random: () => number = Math.random,
): number {
  // Start slightly calmer than WS reconnect (1s -> 2s -> 4s -> 8s -> max 10s with +/-20% jitter).
  return computeReconnectDelayMs(attempt, random, 1_000, 10_000);
}

/**
 * Coalesces concurrent HTTP snapshot fetches into a single in-flight promise so duplicate
 * triggers (e.g. transition refresh + future-cursor resync) never storm `/api/matches`.
 */
export function createCoalescedLoader<T>(loader: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    if (inFlight) return inFlight;
    inFlight = loader().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

export const DEFAULT_CHAT_FEED_LIMIT = 200;
export const HARD_CHAT_FEED_CAP = 500;

/** Extracts normalized 6-digit fractional seconds from an ISO 8601 UTC timestamp string. */
function extractNormalizedMicros(iso: string): string {
  const match = /\.(\d+)Z$/i.exec(iso);
  if (!match) return '000000';
  return match[1]!.padEnd(6, '0').slice(0, 6);
}

/**
 * Merges chat messages (history pages, reconnect catch-up, live WS events) with:
 * - Strict deduplication by stable message ID.
 * - Deterministic chronological ordering by (ms timestamp, microsecond fraction, id tie-breaker).
 * - Bounded cap keeping newest messages when exceeding `maxItems`.
 */
export function mergeChatMessages(
  existing: readonly ChatMessageDto[],
  incoming: readonly ChatMessageDto[],
  maxItems: number = DEFAULT_CHAT_FEED_LIMIT,
): ChatMessageDto[] {
  if (incoming.length === 0) return [...existing];

  const byId = new Map<string, ChatMessageDto>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }

  const sorted = [...byId.values()].sort((a, b) => {
    const timeA = Date.parse(a.createdAt);
    const timeB = Date.parse(b.createdAt);
    if (timeA !== timeB) return timeA - timeB;
    const microA = extractNormalizedMicros(a.createdAt);
    const microB = extractNormalizedMicros(b.createdAt);
    if (microA !== microB) return microA.localeCompare(microB);
    return a.id.localeCompare(b.id);
  });

  if (sorted.length <= maxItems) return sorted;
  return sorted.slice(sorted.length - maxItems);
}

export const MAX_COMMENTARY_CACHE = 200;

/**
 * Pure commentary attachment helper handling out-of-order and early-arrival commentary:
 * - Updates matching BallEvent in `recentBalls` when present (dedupes identical text).
 * - Stores commentary in a bounded `commentaryBySeq` map so commentary arriving BEFORE its
 *   ball (or during history fetch) attaches immediately once that ball arrives.
 * - Never modifies ball ordering or sequence numbers.
 */
export function applyCommentaryEvent(
  recentBalls: readonly BallEvent[],
  commentaryBySeq: ReadonlyMap<number, string>,
  ballSeq: number,
  text: string,
  maxCache: number = MAX_COMMENTARY_CACHE,
): {
  recentBalls: BallEvent[];
  commentaryBySeq: Map<number, string>;
  changed: boolean;
} {
  const existing = commentaryBySeq.get(ballSeq);
  if (existing === text) {
    return {
      recentBalls: recentBalls as BallEvent[],
      commentaryBySeq: commentaryBySeq as Map<number, string>,
      changed: false,
    };
  }

  const nextMap = new Map(commentaryBySeq);
  nextMap.delete(ballSeq);
  nextMap.set(ballSeq, text);
  while (nextMap.size > maxCache) {
    const oldestKey = nextMap.keys().next().value;
    if (oldestKey === undefined) break;
    nextMap.delete(oldestKey);
  }

  let updatedAny = false;
  const nextBalls = recentBalls.map((b) => {
    if (b.seq !== ballSeq || b.commentary === text) return b;
    updatedAny = true;
    return { ...b, commentary: text };
  });

  return {
    recentBalls: updatedAny ? nextBalls : (recentBalls as BallEvent[]),
    commentaryBySeq: nextMap,
    changed: true,
  };
}
