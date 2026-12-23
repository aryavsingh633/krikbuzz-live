/** Immutable single-delivery snapshot stored inside ai_jobs.payload (never reads mutable match state later). */
export interface CommentaryJobPayload {
  matchId: string;
  ballDeliveryId: string;
  seq: number;
  cycleNumber: number;
  inningsNumber: number;
  overNumber: number;
  ballInOver: number;
  deliveryIndexInOver: number;
  overNotation: string;
  isLegal: boolean;
  battingTeamCode: string;
  bowlingTeamCode: string;
  batter: string;
  nonStriker: string;
  bowler: string;
  battingRuns: number;
  extraType: 'NONE' | 'WIDE' | 'NO_BALL' | 'BYE' | 'LEG_BYE';
  extraRuns: number;
  totalRuns: number;
  isBoundary: boolean;
  isWicket: boolean;
  wicketType: string | null;
  dismissedPlayer: string | null;
  scoreRunsAfter: number;
  scoreWicketsAfter: number;
  legalBallsAfter: number;
  targetRuns: number | null;
  eventCode: string;
  /** Optional list of other squad player names (used to catch hallucinated player swaps). */
  otherSquadNames?: string[];
}

export interface ClaimedCommentaryJob {
  id: string;
  dedupeKey: string;
  payload: CommentaryJobPayload;
  attempts: number;
  maxAttempts: number;
  fencingEpoch: bigint;
  workerId: string;
  leaseUntil: Date;
}

export interface CommentaryRecord {
  id: string;
  matchId: string;
  ballSeq: number;
  ballDeliveryId: string;
  text: string;
  model: string;
  createdAt: string;
  cursorTs: string;
}

export interface CommentaryBroadcastEvent {
  type: 'commentary';
  matchId: string;
  ballSeq: number;
  text: string;
  model: string;
  createdAt: string;
}

export interface CommentaryQueueStats {
  pending: number;
  processing: number;
  done: number;
  failed: number;
  oldestPendingAgeSec: number | null;
}

export function buildCommentaryDedupeKey(matchId: string, seq: bigint | number): string {
  return `commentary:${matchId}:${seq.toString()}`;
}
