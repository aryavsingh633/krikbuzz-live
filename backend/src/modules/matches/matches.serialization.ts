import {
  calculateCurrentRunRate,
  calculateRequiredRunRate,
  formatOvers,
  getRemainingLegalBalls,
  getRunsRequiredToWin,
  roundRate,
  toSafeSeqNumber,
} from '../scoring/index.js';
import type { BallDto } from './matches.types.js';

export interface BallQueryRow {
  seq: bigint;
  matchId: string;
  inningsNumber: number;
  overNumber: number;
  legalBallInOver: number;
  deliveryIndexInOver: number;
  isLegal: boolean;
  battingRuns: number;
  extraType: BallDto['extraType'];
  extraRuns: number;
  wideRuns: number;
  noBallRuns: number;
  byeRuns: number;
  legByeRuns: number;
  totalRuns: number;
  isBoundary: boolean;
  completedRuns: number;
  isWicket: boolean;
  wicketType: BallDto['wicketType'];
  scoreRunsAfter: number;
  scoreWicketsAfter: number;
  legalBallsAfter: number;
  eventCode: string;
  description: string;
  createdAt: Date;
  matchCycle: { cycleNumber: number };
  batter: { name: string };
  nonStriker: { name: string };
  bowler: { name: string };
  dismissedPlayer: { name: string } | null;
  commentary: { text: string } | null;
}

export function serializeBallRow(row: BallQueryRow): BallDto {
  const safeSeq = toSafeSeqNumber(row.seq);
  return {
    type: 'ball',
    seq: safeSeq,
    matchId: row.matchId,
    cycleNumber: row.matchCycle.cycleNumber,
    innings: row.inningsNumber,
    over: row.overNumber,
    ballInOver: row.legalBallInOver,
    deliveryIndexInOver: row.deliveryIndexInOver,
    isLegal: row.isLegal,
    battingRuns: row.battingRuns,
    extraType: row.extraType,
    extraRuns: row.extraRuns,
    wideRuns: row.wideRuns,
    noBallRuns: row.noBallRuns,
    byeRuns: row.byeRuns,
    legByeRuns: row.legByeRuns,
    totalRuns: row.totalRuns,
    isBoundary: row.isBoundary,
    completedRuns: row.completedRuns,
    isWicket: row.isWicket,
    wicketType: row.wicketType,
    batter: row.batter.name,
    nonStriker: row.nonStriker.name,
    bowler: row.bowler.name,
    dismissedPlayer: row.dismissedPlayer?.name ?? null,
    eventCode: row.eventCode,
    description: row.description,
    commentary: row.commentary?.text ?? null,
    score: {
      runs: row.scoreRunsAfter,
      wickets: row.scoreWicketsAfter,
      overs: formatOvers(row.legalBallsAfter),
      legalBalls: row.legalBallsAfter,
      runRate: roundRate(calculateCurrentRunRate(row.scoreRunsAfter, row.legalBallsAfter)),
    },
    createdAt: row.createdAt.toISOString(),
  };
}

export function formatInningsSummary(params: {
  inningsNumber: number;
  battingTeamCode: string;
  bowlingTeamCode: string;
  totalRuns: number;
  wickets: number;
  legalBalls: number;
  targetRuns: number | null;
  maxOvers: number;
  isFreeHit: boolean;
}) {
  const remaining = getRemainingLegalBalls(params.legalBalls, params.maxOvers);
  const runsRequired =
    params.inningsNumber === 2
      ? getRunsRequiredToWin(params.totalRuns, params.targetRuns)
      : null;
  return {
    inningsNumber: params.inningsNumber,
    battingTeam: params.battingTeamCode,
    bowlingTeam: params.bowlingTeamCode,
    runs: params.totalRuns,
    wickets: params.wickets,
    overs: formatOvers(params.legalBalls),
    legalBalls: params.legalBalls,
    remainingLegalBalls: remaining,
    runRate: roundRate(calculateCurrentRunRate(params.totalRuns, params.legalBalls)),
    target: params.targetRuns,
    runsRequired,
    requiredRunRate:
      params.inningsNumber === 2
        ? roundRate(calculateRequiredRunRate(params.totalRuns, params.targetRuns, remaining))
        : null,
    isFreeHit: params.isFreeHit,
  };
}
