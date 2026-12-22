import type { ExtraType, WicketType } from '../../generated/prisma/client.js';

export interface MatchSummaryDto {
  id: string;
  title: string;
  isSimulated: boolean;
  status: 'LIVE' | 'COMPLETED';
  lastSeq: number;
  cycleNumber: number;
  maxOvers: number;
  teamA: { code: string; name: string };
  teamB: { code: string; name: string };
  currentInnings: {
    inningsNumber: number;
    battingTeam: string;
    bowlingTeam: string;
    runs: number;
    wickets: number;
    overs: string;
    legalBalls: number;
    runRate: number | null;
    target: number | null;
    requiredRunRate: number | null;
    isFreeHit: boolean;
  } | null;
}

export interface BallDto {
  type: 'ball';
  seq: number;
  matchId: string;
  cycleNumber: number;
  innings: number;
  over: number;
  ballInOver: number;
  deliveryIndexInOver: number;
  isLegal: boolean;
  battingRuns: number;
  extraType: ExtraType;
  extraRuns: number;
  wideRuns: number;
  noBallRuns: number;
  byeRuns: number;
  legByeRuns: number;
  totalRuns: number;
  isBoundary: boolean;
  completedRuns: number;
  isWicket: boolean;
  wicketType: WicketType | null;
  batter: string;
  nonStriker: string;
  bowler: string;
  dismissedPlayer: string | null;
  eventCode: string;
  description: string;
  commentary: string | null;
  score: {
    runs: number;
    wickets: number;
    overs: string;
    legalBalls: number;
    runRate: number | null;
  };
  createdAt: string;
}
