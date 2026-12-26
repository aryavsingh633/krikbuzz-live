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
  /** Authoritative active striker/non-striker/bowler IDs from the persisted innings row. */
  strikerId?: string | null;
  nonStrikerId?: string | null;
  currentBowlerId?: string | null;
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

export interface InningsSummaryMatchStats {
  battingTeam: { code: string; name: string };
  bowlingTeam: { code: string; name: string };
  totalRuns: number;
  wickets: number;
  legalBalls: number;
  maxOvers: number;
  overs: string;
  runRate: number | null;
  extras: {
    total: number;
    wides: number;
    noBalls: number;
    byes: number;
    legByes: number;
  };
  boundaries: {
    fours: number;
    sixes: number;
  };
  targetRuns: number | null;
  marginText: string | null;
}

export interface InningsSummaryApiEntry {
  inningsNumber: 1 | 2;
  inningsId: string;
  inningsStatus: 'LIVE' | 'COMPLETED';
  status: InningsSummaryEntryStatus;
  errorCode: string | null;
  attempts: number;
  maxAttempts: number;
  summary: InningsSummaryDto | null;
  matchStats?: InningsSummaryMatchStats | null;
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

export type T20PhaseKey = 'POWERPLAY' | 'MIDDLE' | 'DEATH';

export interface AnalyticsTeamRef {
  code: string;
  name: string;
}

export interface AnalyticsWicketMarker {
  seq: number;
  wicketNumber: number;
  batterName: string;
  wicketType: string | null;
  overNotation: string;
}

export interface AnalyticsRunsPoint {
  legalBalls: number;
  overs: string;
  runs: number;
  wickets: number;
  runRate: number | null;
  seq: number | null;
  wicketMarkers: AnalyticsWicketMarker[];
}

export interface AnalyticsOverPoint {
  overNumber: number;
  totalRuns: number;
  batterRuns: number;
  extras: number;
  wickets: number;
  legalBalls: number;
  fours: number;
  sixes: number;
  status: 'COMPLETED' | 'PARTIAL';
}

export interface AnalyticsRunRatePoint {
  overNumber: number;
  overs: string;
  legalBalls: number;
  cumulativeRuns: number;
  runRate: number | null;
  requiredRunRate: number | null;
}

export interface AnalyticsPartnership {
  order: number;
  batterA: { playerId: string; name: string };
  batterB: { playerId: string; name: string };
  runs: number;
  legalBalls: number;
  status: 'ACTIVE' | 'COMPLETED';
  startScore: number;
  endScore: number;
  wicketNumber: number | null;
  dismissedBatterName: string | null;
}

export interface AnalyticsPhaseBreakdown {
  phase: T20PhaseKey;
  label: string;
  overRange: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number | null;
  status: 'COMPLETED' | 'IN_PROGRESS';
}

export interface AnalyticsBoundaryBreakdown {
  fours: number;
  sixes: number;
  boundaryRuns: number;
  nonBoundaryRuns: number;
  extrasTotal: number;
  totalRuns: number;
}

export interface AnalyticsWicketEvent {
  wicketNumber: number;
  seq: number;
  overNumber: number;
  overNotation: string;
  batterId: string;
  batterName: string;
  bowlerId: string;
  bowlerName: string;
  wicketType: string | null;
  dismissal: string;
  bowlerCredited: boolean;
  scoreRunsAfter: number;
  scoreWicketsAfter: number;
}

export interface AnalyticsMomentumPoint {
  overNumber: number;
  windowStartOver: number;
  windowEndOver: number;
  windowRuns: number;
  windowLegalBalls: number;
  rollingRunRate: number | null;
  wicketsInOver: number;
}

export interface AnalyticsInningsDto {
  inningsNumber: number;
  status: 'LIVE' | 'COMPLETED';
  battingTeam: AnalyticsTeamRef;
  bowlingTeam: AnalyticsTeamRef;
  summary: {
    runs: number;
    wickets: number;
    legalBalls: number;
    remainingLegalBalls: number;
    overs: string;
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
    fours: number;
    sixes: number;
  };
  activeContext: {
    strikerId: string | null;
    nonStrikerId: string | null;
    currentBowlerId: string | null;
  };
  didNotBat: Array<{ playerId: string; name: string; battingOrder: number }>;
  bowlerExtras: Array<{ playerId: string; wides: number; noBalls: number }>;
  runsProgression: AnalyticsRunsPoint[];
  overs: AnalyticsOverPoint[];
  runRateProgression: AnalyticsRunRatePoint[];
  partnerships: AnalyticsPartnership[];
  phases: AnalyticsPhaseBreakdown[];
  boundaries: AnalyticsBoundaryBreakdown;
  wickets: AnalyticsWicketEvent[];
  momentum: AnalyticsMomentumPoint[];
}

export interface AnalyticsCycleOption {
  cycleNumber: number;
  status: 'LIVE' | 'COMPLETED';
  resultSummary: string | null;
}

export interface MatchAnalyticsDto {
  matchId: string;
  title: string;
  isSimulated: boolean;
  maxOvers: number;
  cycleNumber: number;
  cycleStatus: 'LIVE' | 'COMPLETED';
  isCurrentCycle: boolean;
  resultSummary: string | null;
  lastIncludedSeq: number;
  snapshotAt: string;
  teamA: AnalyticsTeamRef;
  teamB: AnalyticsTeamRef;
  availableCycles: AnalyticsCycleOption[];
  momentumFormula: string;
  innings: AnalyticsInningsDto[];
}
