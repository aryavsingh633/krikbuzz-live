export type ExtraType = 'NONE' | 'WIDE' | 'NO_BALL' | 'BYE' | 'LEG_BYE';

export type DismissalType =
  | 'BOWLED'
  | 'CAUGHT'
  | 'LBW'
  | 'RUN_OUT'
  | 'STUMPED'
  | 'HIT_WICKET';

export type BatterRole = 'STRIKER' | 'NON_STRIKER';

export type BatterStatus = 'YET_TO_BAT' | 'NOT_OUT' | 'OUT';

export type InningsStatus = 'LIVE' | 'COMPLETED';

export type InningsEndReason = 'ALL_OUT' | 'MAX_OVERS' | 'TARGET_REACHED';

export type OverResultStatus = 'COMPLETED' | 'VOIDED';

export type PredictionBucket = '0-5' | '6-10' | '11+';

export type PlayerRole = 'BATTER' | 'BOWLER' | 'ALL_ROUNDER' | 'WK';

export type ScoringErrorCode =
  | 'INVALID_STATE'
  | 'INNINGS_ALREADY_COMPLETED'
  | 'MATCH_ALREADY_COMPLETED'
  | 'INVALID_DELIVERY'
  | 'INVALID_EXTRAS'
  | 'INVALID_DISMISSAL'
  | 'FREE_HIT_RESTRICTION'
  | 'INVALID_PLAYER'
  | 'INVALID_BOWLER'
  | 'BOWLER_QUOTA_EXCEEDED'
  | 'CONSECUTIVE_OVER_NOT_ALLOWED'
  | 'MISSING_INCOMING_BATTER'
  | 'SEQUENCE_ERROR'
  | 'UNSAFE_INTEGER';

export interface MatchFormatConfig {
  readonly maxOvers: number;
  readonly maxWickets: number;
  readonly legalBallsPerOver: number;
  readonly maxOversPerBowler: number;
}

export interface PlayerIdentity {
  readonly id: string;
  readonly name: string;
  readonly role: PlayerRole;
  readonly battingOrder: number;
  readonly canBowl: boolean;
}

export interface TeamRoster {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly shortName: string;
  readonly players: readonly PlayerIdentity[];
}

export interface DismissalInfo {
  readonly type: DismissalType;
  readonly bowlerId: string | null;
  readonly description: string;
}

export interface BatterStats {
  readonly playerId: string;
  readonly name: string;
  readonly battingOrder: number;
  readonly status: BatterStatus;
  readonly runs: number;
  readonly ballsFaced: number;
  readonly fours: number;
  readonly sixes: number;
  readonly dismissal: DismissalInfo | null;
}

export interface BowlerStats {
  readonly playerId: string;
  readonly name: string;
  readonly legalBalls: number;
  readonly runsConceded: number;
  readonly wickets: number;
  readonly wides: number;
  readonly noBalls: number;
  readonly maidens: number;
}

export interface ExtrasBreakdown {
  readonly wides: number;
  readonly noBalls: number;
  readonly byes: number;
  readonly legByes: number;
  readonly total: number;
}

export interface ActiveOverState {
  /** 1-indexed over number currently in progress (1..maxOvers). */
  readonly overNumber: number;
  readonly bowlerId: string | null;
  readonly legalBalls: number;
  /** Includes wides and no-balls so every physical delivery in the over has a unique index. */
  readonly deliveryCount: number;
  readonly teamRuns: number;
  /** Runs charged to the bowler (excludes byes/leg-byes) used for maiden determination. */
  readonly bowlerRuns: number;
  readonly wickets: number;
}

export interface OverResultRecord {
  readonly inningsNumber: 1 | 2;
  readonly overNumber: number;
  readonly totalRuns: number;
  readonly wickets: number;
  readonly legalBalls: number;
  readonly totalDeliveries: number;
  readonly status: OverResultStatus;
  readonly actualBucket: PredictionBucket | null;
}

/**
 * Discriminated union for raw wicket inputs so non-run-out dismissals cannot omit
 * or misassign valid batter roles while run-outs cleanly identify either end.
 */
export type WicketInput =
  | {
      readonly type: 'RUN_OUT';
      readonly dismissedRole: BatterRole;
    }
  | {
      readonly type: 'BOWLED' | 'CAUGHT' | 'LBW' | 'STUMPED' | 'HIT_WICKET';
      readonly dismissedRole: 'STRIKER';
    };

/**
 * Discriminated union for raw delivery inputs.
 * Callers supply only the ball outcome — never pre-calculated totals, legal balls, or run rates.
 */
export type DeliveryInput =
  | {
      readonly extraType: 'NONE';
      readonly bowlerId: string;
      readonly battingRuns: number;
      readonly isBoundary?: boolean;
      /** Defaults to 0 for boundaries and battingRuns for running deliveries. */
      readonly completedRuns?: number;
      readonly wicket?: WicketInput;
      readonly incomingBatterId?: string;
      readonly seq?: bigint;
    }
  | {
      readonly extraType: 'WIDE';
      readonly bowlerId: string;
      /** Additional runs beyond the automatic 1-run wide penalty (e.g., 1 for wide+1, 4 for wide-boundary). */
      readonly additionalRuns?: number;
      readonly isBoundary?: boolean;
      /** Physical runs completed by running (excludes automatic penalty and boundary). */
      readonly completedRuns?: number;
      readonly wicket?: WicketInput;
      readonly incomingBatterId?: string;
      readonly seq?: bigint;
    }
  | {
      readonly extraType: 'NO_BALL';
      readonly bowlerId: string;
      readonly battingRuns?: number;
      /** Optional bye/leg-bye runs off a no-ball (separate from the automatic 1-run penalty). */
      readonly byeRuns?: number;
      readonly legByeRuns?: number;
      readonly isBoundary?: boolean;
      readonly completedRuns?: number;
      readonly wicket?: WicketInput;
      readonly incomingBatterId?: string;
      readonly seq?: bigint;
    }
  | {
      readonly extraType: 'BYE' | 'LEG_BYE';
      readonly bowlerId: string;
      readonly extraRuns: number;
      readonly isBoundary?: boolean;
      readonly completedRuns?: number;
      readonly wicket?: WicketInput;
      readonly incomingBatterId?: string;
      readonly seq?: bigint;
    };

export interface DeliveryExtras {
  readonly wideRuns: number;
  readonly noBallPenalty: number;
  readonly byeRuns: number;
  readonly legByeRuns: number;
  readonly total: number;
}

export interface ProcessedDelivery {
  readonly seq: bigint | null;
  readonly inningsNumber: 1 | 2;
  readonly overNumber: number;
  readonly legalBallInOver: number;
  readonly deliveryIndexInOver: number;
  readonly isLegal: boolean;
  readonly wasFreeHit: boolean;
  readonly batterId: string;
  readonly nonStrikerId: string;
  readonly bowlerId: string;
  readonly extraType: ExtraType;
  readonly battingRuns: number;
  readonly extras: DeliveryExtras;
  readonly totalRuns: number;
  readonly bowlerRunsConceded: number;
  readonly isBoundary: boolean;
  readonly isFour: boolean;
  readonly isSix: boolean;
  readonly isWicket: boolean;
  readonly wicketType: DismissalType | null;
  readonly dismissedPlayerId: string | null;
  readonly bowlerCreditedWicket: boolean;
  readonly scoreRunsAfter: number;
  readonly scoreWicketsAfter: number;
  readonly legalBallsAfter: number;
  readonly oversAfter: string;
  readonly freeHitAfter: boolean;
  readonly strikerAfterId: string | null;
  readonly nonStrikerAfterId: string | null;
  readonly eventCode: string;
  readonly description: string;
}

/**
 * Bounded active innings state — intentionally does NOT embed an unbounded delivery history array
 * so per-ball scoring stays O(1) for the always-live simulator.
 */
export interface InningsState {
  readonly inningsNumber: 1 | 2;
  readonly config: MatchFormatConfig;
  readonly battingTeam: TeamRoster;
  readonly bowlingTeam: TeamRoster;
  readonly status: InningsStatus;
  readonly endReason: InningsEndReason | null;
  readonly totalRuns: number;
  readonly wickets: number;
  readonly legalBalls: number;
  readonly extras: ExtrasBreakdown;
  readonly targetRuns: number | null;
  readonly strikerId: string | null;
  readonly nonStrikerId: string | null;
  readonly currentBowlerId: string | null;
  readonly previousBowlerId: string | null;
  readonly freeHit: boolean;
  readonly currentOver: ActiveOverState;
  readonly lastSeq: bigint | null;
  readonly batters: Readonly<Record<string, BatterStats>>;
  readonly bowlers: Readonly<Record<string, BowlerStats>>;
}

export interface DeliveryOutcome {
  readonly state: InningsState;
  readonly delivery: ProcessedDelivery;
  readonly completedOver: OverResultRecord | null;
  readonly voidedOver: OverResultRecord | null;
  readonly inningsCompleted: boolean;
}

export type MatchCycleStatus = 'LIVE' | 'COMPLETED';

export type MatchResultOutcome =
  | { readonly status: 'IN_PROGRESS' }
  | {
      readonly status: 'WIN_BY_RUNS';
      readonly winnerTeamId: string;
      readonly winnerTeamCode: string;
      readonly marginRuns: number;
      readonly summary: string;
    }
  | {
      readonly status: 'WIN_BY_WICKETS';
      readonly winnerTeamId: string;
      readonly winnerTeamCode: string;
      readonly marginWickets: number;
      readonly ballsRemaining: number;
      readonly summary: string;
    }
  | {
      readonly status: 'TIE';
      readonly summary: string;
    };

export interface MatchState {
  readonly matchId: string;
  readonly cycleNumber: number;
  readonly isSimulated: boolean;
  readonly config: MatchFormatConfig;
  readonly teamA: TeamRoster;
  readonly teamB: TeamRoster;
  readonly status: MatchCycleStatus;
  readonly firstInnings: InningsState;
  readonly secondInnings: InningsState | null;
  readonly currentInningsNumber: 1 | 2;
  readonly result: MatchResultOutcome;
}
