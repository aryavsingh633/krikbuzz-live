import type { InningsState, ProcessedDelivery } from '../scoring/index.js';
import type { CommentaryJobPayload } from './commentary.types.js';

export interface BuildCommentaryContextInput {
  matchId: string;
  ballDeliveryId: string;
  seq: number;
  cycleNumber: number;
  inningsNumber: number;
  delivery: ProcessedDelivery;
  stateBefore: InningsState;
  stateAfter: InningsState;
}

/**
 * Constructs the immutable historical single-ball fact snapshot saved into `ai_jobs.payload`.
 * Using only persisted delivery-time facts guarantees the async worker never describes an
 * older ball using newer mutable match state.
 */
export function buildCommentaryContext(input: BuildCommentaryContextInput): CommentaryJobPayload {
  const { delivery, stateBefore, stateAfter } = input;
  const batter =
    stateBefore.battingTeam.players.find((p) => p.id === delivery.batterId)?.name ?? 'Batter';
  const nonStriker =
    stateBefore.battingTeam.players.find((p) => p.id === delivery.nonStrikerId)?.name ??
    'Non-striker';
  const bowler =
    stateBefore.bowlingTeam.players.find((p) => p.id === delivery.bowlerId)?.name ?? 'Bowler';
  const dismissedPlayer = delivery.dismissedPlayerId
    ? (stateBefore.battingTeam.players.find((p) => p.id === delivery.dismissedPlayerId)?.name ??
      null)
    : null;

  const allowedSet = new Set([batter, nonStriker, bowler, dismissedPlayer].filter(Boolean));
  const otherSquadNames = [
    ...stateBefore.battingTeam.players.map((p) => p.name),
    ...stateBefore.bowlingTeam.players.map((p) => p.name),
  ].filter((name) => !allowedSet.has(name));

  const completedOvers = Math.floor(delivery.legalBallsAfter / 6);
  const ballsInCompleted = delivery.legalBallsAfter % 6;

  return {
    matchId: input.matchId,
    ballDeliveryId: input.ballDeliveryId,
    seq: input.seq,
    cycleNumber: input.cycleNumber,
    inningsNumber: input.inningsNumber,
    overNumber: delivery.overNumber,
    ballInOver: delivery.legalBallInOver,
    deliveryIndexInOver: delivery.deliveryIndexInOver,
    overNotation: `${completedOvers}.${ballsInCompleted}`,
    isLegal: delivery.isLegal,
    battingTeamCode: stateAfter.battingTeam.code,
    bowlingTeamCode: stateAfter.bowlingTeam.code,
    batter,
    nonStriker,
    bowler,
    battingRuns: delivery.battingRuns,
    extraType: delivery.extraType,
    extraRuns: delivery.extras.total,
    totalRuns: delivery.totalRuns,
    isBoundary: delivery.isBoundary,
    isWicket: delivery.isWicket,
    wicketType: delivery.wicketType,
    dismissedPlayer,
    scoreRunsAfter: delivery.scoreRunsAfter,
    scoreWicketsAfter: delivery.scoreWicketsAfter,
    legalBallsAfter: delivery.legalBallsAfter,
    targetRuns: stateAfter.targetRuns,
    eventCode: delivery.eventCode,
    otherSquadNames,
  };
}
