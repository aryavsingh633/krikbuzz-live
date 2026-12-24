export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'error';

export interface MatchSummary {
  id: string;
  title: string;
  isSimulated: boolean;
  simEnabled?: boolean;
  status: 'LIVE' | 'COMPLETED';
  lastSeq: number;
  cycleNumber: number;
  maxOvers: number;
  resultSummary?: string | null;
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
    remainingLegalBalls?: number;
    runRate: number | null;
    target: number | null;
    runsRequired?: number | null;
    requiredRunRate: number | null;
    isFreeHit: boolean;
  } | null;
}

export interface ScorecardBatter {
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

export interface ScorecardBowler {
  playerId: string;
  name: string;
  overs: string;
  legalBalls: number;
  maidens: number;
  runsConceded: number;
  wickets: number;
  economy: number | null;
}

export interface ScorecardFallOfWicket {
  wicketNumber: number;
  scoreRuns: number;
  overs: string;
  batterName: string;
  dismissal: string;
}

export interface ScorecardInnings {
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
  batting: ScorecardBatter[];
  bowling: ScorecardBowler[];
  fallOfWickets: ScorecardFallOfWicket[];
}

export interface MatchScorecard {
  matchId: string;
  title: string;
  isSimulated: boolean;
  cycleNumber: number;
  cycleStatus: 'LIVE' | 'COMPLETED';
  maxOvers: number;
  lastSeq: number;
  resultSummary: string | null;
  innings: ScorecardInnings[];
}

export interface BallEvent {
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
  extraType: 'NONE' | 'WIDE' | 'NO_BALL' | 'BYE' | 'LEG_BYE';
  extraRuns: number;
  wideRuns: number;
  noBallRuns: number;
  byeRuns: number;
  legByeRuns: number;
  totalRuns: number;
  isBoundary: boolean;
  completedRuns: number;
  isWicket: boolean;
  wicketType: string | null;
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

export interface ConnectedEvent {
  type: 'connected';
  matchId: string;
  latestSeq: number;
  replayFrom: number | null;
}

export interface WsErrorEvent {
  type: 'error';
  code: string;
  message: string;
}

export interface LeaderboardUpdatedEvent {
  type: 'leaderboard.updated';
  matchId: string;
  cycleNumber: number;
  innings: number;
  over: number;
  status: 'COMPLETED' | 'VOIDED';
  settledThroughSeq: number;
}

export interface ChatMessageDto {
  id: string;
  matchId: string;
  authorName: string;
  text: string;
  createdAt: string;
}

export interface ChatStreamEvent {
  type: 'chat';
  matchId: string;
  message: {
    id: string;
    authorName: string;
    text: string;
    createdAt: string;
  };
}

export interface CommentaryStreamEvent {
  type: 'commentary';
  matchId: string;
  ballSeq: number;
  text: string;
  model?: string;
  createdAt?: string;
}

export interface InningsSummaryHighlight {
  factId: string;
  category: string;
  title: string;
  description: string;
  factLine: string;
}

export interface InningsSummarySnapshot {
  matchId: string;
  cycleNumber: number;
  inningsNumber: 1 | 2;
  battingTeam: { code: string; name: string };
  bowlingTeam: { code: string; name: string };
  totalRuns: number;
  wickets: number;
  legalBalls: number;
  maxOvers: number;
  overs: string;
  runRate: number | null;
  targetRuns: number | null;
  chaseOutcome: 'WON_BY_WICKETS' | 'WON_BY_RUNS' | 'TIED' | null;
  marginText: string | null;
  completionReason: string;
  terminalSeq: number;
}

export interface InningsSummaryDto {
  id: string;
  matchId: string;
  matchCycleId: string;
  cycleNumber: number;
  inningsId: string;
  inningsNumber: 1 | 2;
  terminalSeq: number;
  highlights: InningsSummaryHighlight[];
  snapshot: InningsSummarySnapshot;
  provider: string;
  model: string;
  generatedAt: string;
}

export type InningsSummaryEntryStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'UNAVAILABLE';

export interface InningsSummaryApiEntry {
  inningsNumber: 1 | 2;
  inningsId: string;
  inningsStatus: 'LIVE' | 'COMPLETED';
  status: InningsSummaryEntryStatus;
  errorCode: string | null;
  attempts: number;
  maxAttempts: number;
  summary: InningsSummaryDto | null;
}

export interface InningsSummaryApiResponse {
  matchId: string;
  cycleNumber: number;
  cycleStatus: 'LIVE' | 'COMPLETED';
  summaries: InningsSummaryApiEntry[];
}

export interface InningsSummaryStreamEvent {
  type: 'innings.summary';
  matchId: string;
  cycleNumber: number;
  inningsNumber: 1 | 2;
  terminalSeq: number;
  summary: InningsSummaryDto;
}

export type ServerStreamEvent =
  | BallEvent
  | ConnectedEvent
  | WsErrorEvent
  | LeaderboardUpdatedEvent
  | ChatStreamEvent
  | CommentaryStreamEvent
  | InningsSummaryStreamEvent;
