import type { GeneratedDelivery } from './simulator.generator.js';
import type {
  InningsState,
  MatchResultOutcome,
  OverResultRecord,
  ProcessedDelivery,
  TeamRoster,
} from '../scoring/index.js';

export interface SimulatorLeaseState {
  matchId: string;
  ownerId: string;
  fencingEpoch: bigint;
  leaseUntil: Date;
}

export interface CommittedDeliveryEvent {
  type: 'ball';
  matchId: string;
  seq: number;
  cycleNumber: number;
  inningsNumber: 1 | 2;
  delivery: ProcessedDelivery;
  completedOver: OverResultRecord | null;
  voidedOver: OverResultRecord | null;
  inningsCompleted: boolean;
  matchCompleted: boolean;
  matchResult: MatchResultOutcome | null;
  battingTeamCode: string;
  bowlingTeamCode: string;
  targetRuns: number | null;
  maxOvers: number;
  createdAt: string;
  /** Optional Phase 5/8 attachment (null until AI commentary worker runs). */
  commentary: string | null;
  /** Non-null when an over COMPLETED or VOIDED and predictions settled in the same tx. */
  settledOver?: {
    inningsNumber: number;
    overNumber: number;
    status: 'COMPLETED' | 'VOIDED';
    settledCount: number;
    voidedCount: number;
  } | null;
}

/**
 * Post-commit hook reserved for Phase 5 WebSocket broadcasting.
 * Subscribers are notified ONLY after the PostgreSQL transaction commits, via non-blocking
 * microtask/promise dispatch so slow or failing subscribers cannot stall the next delivery
 * or roll back committed state. Phase 5's WS hub pairs this immediate push with PostgreSQL
 * reconciliation (lastBroadcastSeq) to recover any missed notifications.
 */
export type DeliveryCommittedListener = (event: CommittedDeliveryEvent) => void | Promise<void>;

export interface ActiveMatchContext {
  matchId: string;
  isSimulated: boolean;
  maxOvers: number;
  lastSeq: bigint;
  cycleId: string;
  cycleNumber: number;
  inningsId: string;
  inningsNumber: 1 | 2;
  teamA: TeamRoster;
  teamB: TeamRoster;
  firstInningsTotalRuns: number | null;
  inningsState: InningsState;
}

export interface StepDeliveryOptions {
  /** Required for auto-simulator ticks to verify lease ownership inside the commit tx. */
  lease?: {
    ownerId: string;
    fencingEpoch: bigint;
  };
  /** Optional optimistic guard against unexpected sequence drift. */
  expectedLastSeq?: bigint;
  /** Injectable PRNG for deterministic automated tests. */
  random?: () => number;
  /** Optional custom generator (still fully validated by applyDelivery & DB constraints). */
  deliveryGenerator?: (state: InningsState) => GeneratedDelivery;
}

export interface StepDeliveryResult {
  event: CommittedDeliveryEvent;
  nextCycleCreated: boolean;
  nextInningsCreated: boolean;
  txDurationMs: number;
}

export interface SimulatorMetrics {
  ownerId: string;
  isLeader: boolean;
  fencingEpoch: string | null;
  committedDeliveries: number;
  failedTransactions: number;
  consecutiveFailures: number;
  leaseOwnershipChanges: number;
  cadenceViolationsOver3s: number;
  lastCommitAtMs: number | null;
  lastIntervalMs: number | null;
  minIntervalMs: number | null;
  maxIntervalMs: number | null;
  lastTxDurationMs: number | null;
}
