export type AskIntent =
  | 'CURRENT_SCORE'
  | 'CURRENT_RUN_RATE'
  | 'REQUIRED_RUN_RATE'
  | 'RUNS_REQUIRED_TO_WIN'
  | 'REMAINING_LEGAL_BALLS'
  | 'TOP_SCORERS'
  | 'TOP_BOWLERS'
  | 'PLAYER_BATTING_STATS'
  | 'PLAYER_BOWLING_STATS'
  | 'LAST_OVER_SUMMARY'
  | 'RECENT_DELIVERIES'
  | 'MATCH_RESULT'
  | 'PREVIOUS_MATCH_RESULT'
  | 'UNSUPPORTED';

export interface AskClassifiedIntent {
  intent: AskIntent;
  playerName: string | null;
  inningsNumber: 1 | 2 | null;
}

export interface AskSnapshotMeta {
  matchId: string;
  cycleNumber: number;
  innings: number | null;
  lastSeq: number;
  overs: string | null;
  score: string | null;
}

export interface AskResponse {
  /** Official required contract field — always grounded in verified DB snapshot facts or refusal. */
  answer: string;
  grounded: boolean;
  intent: AskIntent;
  snapshot: AskSnapshotMeta;
}

export interface AskBattingLeader {
  playerId: string;
  name: string;
  runs: number;
  ballsFaced: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  isOut: boolean;
}

export interface AskBowlingLeader {
  playerId: string;
  name: string;
  wickets: number;
  runsConceded: number;
  legalBalls: number;
  overs: string;
  economy: number | null;
  maidens: number;
}

export interface AskOverSummary {
  overNumber: number;
  totalRuns: number;
  wickets: number;
  deliveries: string[];
  isComplete: boolean;
}

export interface AskRecentDelivery {
  seq: number;
  overNotation: string;
  batter: string;
  bowler: string;
  eventCode: string;
  totalRuns: number;
  isWicket: boolean;
  description: string;
}

export interface AskCycleResult {
  cycleNumber: number;
  status: 'LIVE' | 'COMPLETED';
  winnerTeamName: string | null;
  resultSummary: string | null;
}

export interface AskMatchScoreFacts {
  cycleNumber: number;
  cycleStatus: 'LIVE' | 'COMPLETED';
  inningsNumber: number;
  inningsStatus: 'LIVE' | 'COMPLETED';
  battingTeamCode: string;
  battingTeamName: string;
  bowlingTeamCode: string;
  bowlingTeamName: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  maxOvers: number;
  overs: string;
  currentRunRate: number | null;
  requiredRunRate: number | null;
  targetRuns: number | null;
  runsRequired: number | null;
  remainingLegalBalls: number;
  isFreeHit: boolean;
  extras: { total: number; wides: number; noBalls: number; byes: number; legByes: number };
}

export interface AskDataContext {
  matchId: string;
  maxOvers: number;
  lastSeq: number;
  activeCycle: AskCycleResult;
  previousCycle: AskCycleResult | null;
  score: AskMatchScoreFacts | null;
  rosterNames: string[];
}
