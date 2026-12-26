import type { LeaderboardEntry } from '../api/predictions';
import type { BallEvent } from '../types/realtime';

export type DeliveryFeedbackKind = 'four' | 'six' | 'wicket' | 'none';

/**
 * Classifies a delivery strictly for visual feedback (never infers boundaries from totalRuns,
 * so 4 byes / 4 leg-byes / wide+4 never trigger batter boundary highlights).
 */
export function classifyDeliveryFeedback(
  ball: Pick<BallEvent, 'isWicket' | 'isBoundary' | 'battingRuns'>,
): DeliveryFeedbackKind {
  if (ball.isWicket) return 'wicket';
  if (ball.isBoundary && ball.battingRuns === 6) return 'six';
  if (ball.isBoundary && ball.battingRuns === 4) return 'four';
  return 'none';
}

/**
 * Replay-safe gate deciding whether a delivery should trigger a brief visual celebration:
 * - Never fires on initial hydration (`prevSeq === null`).
 * - Never fires for duplicates, older seqs, or catch-up bursts (`seq !== prevSeq + 1`).
 * - Never fires for sequential replay frames (`ball.seq <= replayThroughSeq`).
 * - Never fires while offline/cached or for stale cycle/innings deliveries.
 */
export function shouldTriggerDeliveryFeedback(params: {
  prevSeq: number | null;
  ball: Pick<BallEvent, 'seq' | 'cycleNumber' | 'innings' | 'isWicket' | 'isBoundary' | 'battingRuns'> | null;
  currentCycle: number;
  currentInnings: number | null | undefined;
  isLiveConnected: boolean;
  /** Server watermark from latest WS `connected` frame; any ball <= this seq is replay. */
  replayThroughSeq?: number;
}): DeliveryFeedbackKind {
  const { prevSeq, ball, currentCycle, currentInnings, isLiveConnected, replayThroughSeq = 0 } = params;
  if (!isLiveConnected || !ball || prevSeq === null) return 'none';
  if (currentInnings === null || currentInnings === undefined) return 'none';
  if (ball.cycleNumber !== currentCycle || ball.innings !== currentInnings) return 'none';
  // Suppress sequential reconnect replay frames that arrive one by one <= handshake watermark.
  if (ball.seq <= replayThroughSeq) return 'none';
  // Require strictly monotonic single-step advance to suppress gaps or catch-up bursts.
  if (ball.seq !== prevSeq + 1) return 'none';
  return classifyDeliveryFeedback(ball);
}

/** True only when a ball is strictly newer than the server handshake replay watermark. */
export function isPostHandshakeLiveBall(
  prevSeq: number | null,
  ballSeq: number,
  replayThroughSeq: number,
  isLiveConnected: boolean,
): boolean {
  if (!isLiveConnected || prevSeq === null) return false;
  if (ballSeq <= replayThroughSeq) return false;
  return ballSeq === prevSeq + 1;
}

/** Returns true only when an already-hydrated authoritative score key actually changed. */
export function hasScoreChanged(prevScoreKey: string | null, nextScoreKey: string | null): boolean {
  if (prevScoreKey === null || nextScoreKey === null) return false;
  return prevScoreKey !== nextScoreKey;
}

/**
 * Returns user IDs whose authoritative points changed relative to a prior non-empty snapshot.
 * Returns an empty set on initial load so existing fans are never falsely flashed as gaining points.
 */
export function detectChangedLeaderboardUsers(
  prevPoints: ReadonlyMap<string, number> | null,
  nextEntries: ReadonlyArray<Pick<LeaderboardEntry, 'userId' | 'points'>>,
): Set<string> {
  const changed = new Set<string>();
  if (!prevPoints || prevPoints.size === 0) return changed;
  for (const entry of nextEntries) {
    const prev = prevPoints.get(entry.userId);
    if (prev !== undefined && prev !== entry.points) {
      changed.add(entry.userId);
    }
  }
  return changed;
}
