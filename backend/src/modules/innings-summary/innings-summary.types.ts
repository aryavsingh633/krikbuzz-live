export type InningsSummaryFactCategory =
  | 'innings_total'
  | 'top_batter'
  | 'best_bowler'
  | 'best_over'
  | 'chase_outcome'
  | 'extras'
  | 'boundaries'
  | 'wickets';

export interface InningsSummaryFact {
  readonly factId: string;
  readonly category: InningsSummaryFactCategory;
  /** Deterministic authoritative stat line attached to the highlight for exact display. */
  readonly factLine: string;
  /** Players permitted to be named in a highlight citing this fact. */
  readonly playerNames: readonly string[];
  /** Team codes/names permitted to be referenced in this fact. */
  readonly teamCodes: readonly string[];
  /** Exact integer/decimal numbers permitted inside this specific highlight. */
  readonly allowedNumbers: readonly number[];
  /** Exact over notations (e.g., "4.3", "20.0") permitted in this highlight. */
  readonly allowedOvers: readonly string[];
  /** Exact slash-separated scores/figures (e.g., "165/6", "3/24") permitted in this highlight. */
  readonly allowedFigures: readonly string[];
  /**
   * Exact contextual over/target constraints (never added to global `allowedNumbers` so an
   * over count like "17" or "3" can never pass as a wicket or run count).
   */
  readonly expectedCompletedOvers?: number | null;
  readonly expectedRemainingBalls?: number | null;
  readonly expectedMaxOvers?: number | null;
  readonly expectedTargetRuns?: number | null;
}

export interface InningsSummaryHighlight {
  readonly factId: string;
  readonly category: InningsSummaryFactCategory;
  readonly title: string;
  readonly description: string;
  /** Server-attached authoritative formatted numeric fact. */
  readonly factLine: string;
}

export interface InningsSummaryBatterLeader {
  readonly playerId: string;
  readonly name: string;
  readonly runs: number;
  readonly ballsFaced: number;
  readonly fours: number;
  readonly sixes: number;
  readonly strikeRate: number;
  readonly isOut: boolean;
  readonly tiedCount: number;
}

export interface InningsSummaryBowlerLeader {
  readonly playerId: string;
  readonly name: string;
  readonly wickets: number;
  readonly runsConceded: number;
  readonly legalBalls: number;
  readonly overs: string;
  readonly economy: number | null;
  readonly maidens: number;
  readonly tiedCount: number;
}

export interface InningsSummaryOverHighlight {
  readonly overNumber: number;
  readonly totalRuns: number;
  readonly wickets: number;
  readonly fours: number;
  readonly sixes: number;
  readonly legalBalls: number;
}

export type InningsCompletionReason =
  | 'OVERS_COMPLETED'
  | 'ALL_OUT'
  | 'TARGET_CHASED'
  | 'COMPLETED';

export type InningsChaseOutcome =
  | 'WON_BY_WICKETS'
  | 'WON_BY_RUNS'
  | 'TIED'
  | null;

export interface InningsSummarySnapshot {
  readonly matchId: string;
  readonly cycleNumber: number;
  readonly inningsNumber: 1 | 2;
  readonly battingTeam: { readonly code: string; readonly name: string };
  readonly bowlingTeam: { readonly code: string; readonly name: string };
  readonly totalRuns: number;
  readonly wickets: number;
  readonly legalBalls: number;
  readonly maxOvers: number;
  readonly overs: string;
  readonly runRate: number | null;
  readonly extras: {
    readonly total: number;
    readonly wides: number;
    readonly noBalls: number;
    readonly byes: number;
    readonly legByes: number;
  };
  readonly targetRuns: number | null;
  readonly chaseOutcome: InningsChaseOutcome;
  readonly marginText: string | null;
  readonly completionReason: InningsCompletionReason;
  readonly terminalSeq: number;
  readonly boundaries: { readonly fours: number; readonly sixes: number };
  readonly highestScorer: InningsSummaryBatterLeader | null;
  readonly bestBowler: InningsSummaryBowlerLeader | null;
  readonly highestCompletedOver: InningsSummaryOverHighlight | null;
}

export interface InningsSummaryContext {
  readonly snapshot: InningsSummarySnapshot;
  readonly allowlistedFacts: readonly InningsSummaryFact[];
  readonly allPlayerNames: readonly string[];
  readonly allTeamCodes: readonly string[];
  readonly allTeamNames: readonly string[];
  readonly battingPerformances: readonly InningsSummaryBatterLeader[];
  readonly bowlingPerformances: readonly InningsSummaryBowlerLeader[];
}

export interface InningsSummaryJobPayload {
  readonly matchId: string;
  readonly matchCycleId: string;
  readonly cycleNumber: number;
  readonly inningsId: string;
  readonly inningsNumber: 1 | 2;
  readonly terminalSeq: number;
}

export interface ClaimedInningsSummaryJob {
  readonly id: string;
  readonly dedupeKey: string;
  readonly payload: InningsSummaryJobPayload;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly workerId: string;
  readonly fencingEpoch: bigint;
  readonly lastError?: string | null;
}

export interface InningsSummaryDto {
  readonly id: string;
  readonly matchId: string;
  readonly matchCycleId: string;
  readonly cycleNumber: number;
  readonly inningsId: string;
  readonly inningsNumber: 1 | 2;
  readonly terminalSeq: number;
  readonly highlights: readonly InningsSummaryHighlight[];
  readonly snapshot: InningsSummarySnapshot;
  readonly provider: string;
  readonly model: string;
  readonly generatedAt: string;
}

export type InningsSummaryEntryStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'UNAVAILABLE';

export interface InningsSummaryMatchStats {
  readonly battingTeam: { readonly code: string; readonly name: string };
  readonly bowlingTeam: { readonly code: string; readonly name: string };
  readonly totalRuns: number;
  readonly wickets: number;
  readonly legalBalls: number;
  readonly maxOvers: number;
  readonly overs: string;
  readonly runRate: number | null;
  readonly extras: {
    readonly total: number;
    readonly wides: number;
    readonly noBalls: number;
    readonly byes: number;
    readonly legByes: number;
  };
  readonly boundaries: {
    readonly fours: number;
    readonly sixes: number;
  };
  readonly targetRuns: number | null;
  readonly marginText: string | null;
}

export interface InningsSummaryApiEntry {
  readonly inningsNumber: 1 | 2;
  readonly inningsId: string;
  readonly inningsStatus: 'LIVE' | 'COMPLETED';
  readonly status: InningsSummaryEntryStatus;
  readonly errorCode: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly summary: InningsSummaryDto | null;
  /** Authoritative persisted match statistics populated when a completed innings has no AI summary. */
  readonly matchStats?: InningsSummaryMatchStats | null;
}

export interface InningsSummaryApiResponse {
  readonly matchId: string;
  readonly cycleNumber: number;
  readonly cycleStatus: 'LIVE' | 'COMPLETED';
  readonly summaries: readonly InningsSummaryApiEntry[];
}

export interface InningsSummaryBroadcastEvent {
  readonly type: 'innings.summary';
  readonly matchId: string;
  readonly cycleNumber: number;
  readonly inningsNumber: 1 | 2;
  readonly terminalSeq: number;
  readonly summary: InningsSummaryDto;
}

export function buildInningsSummaryDedupeKey(inningsId: string): string {
  return `innings-summary:${inningsId}`;
}
