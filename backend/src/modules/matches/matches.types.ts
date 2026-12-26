import type { ExtraType, WicketType } from '../../generated/prisma/client.js';

export interface MatchSummaryDto {
  id: string;
  title: string;
  isSimulated: boolean;
  simEnabled: boolean;
  status: 'LIVE' | 'COMPLETED';
  lastSeq: number;
  cycleNumber: number;
  maxOvers: number;
  resultSummary: string | null;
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
    remainingLegalBalls: number;
    runRate: number | null;
    target: number | null;
    runsRequired: number | null;
    requiredRunRate: number | null;
    isFreeHit: boolean;
  } | null;
}

export interface ScorecardBatterDto {
  playerId: string;
  name: string;
  battingOrder: number;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number | null;
  isOut: boolean;
  dismissal: string;
}

export interface ScorecardBowlerDto {
  playerId: string;
  name: string;
  overs: string;
  legalBalls: number;
  maidens: number;
  runsConceded: number;
  wickets: number;
  economy: number | null;
}

export interface ScorecardFallOfWicketDto {
  wicketNumber: number;
  scoreRuns: number;
  overs: string;
  batterName: string;
  dismissal: string;
}

export interface ScorecardInningsDto {
  inningsNumber: number;
  status: 'LIVE' | 'COMPLETED';
  battingTeam: { code: string; name: string };
  bowlingTeam: { code: string; name: string };
  runs: number;
  wickets: number;
  overs: string;
  legalBalls: number;
  remainingLegalBalls: number;
  runRate: number | null;
  target: number | null;
  runsRequired: number | null;
  requiredRunRate: number | null;
  extras: {
    total: number;
    wides: number;
    noBalls: number;
    byes: number;
    legByes: number;
  };
  strikerId: string | null;
  nonStrikerId: string | null;
  currentBowlerId: string | null;
  batting: ScorecardBatterDto[];
  bowling: ScorecardBowlerDto[];
  fallOfWickets: ScorecardFallOfWicketDto[];
}

export interface MatchScorecardDto {
  matchId: string;
  title: string;
  isSimulated: boolean;
  cycleNumber: number;
  cycleStatus: 'LIVE' | 'COMPLETED';
  maxOvers: number;
  lastSeq: number;
  resultSummary: string | null;
  innings: ScorecardInningsDto[];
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
