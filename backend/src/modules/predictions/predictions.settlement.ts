import type { Prisma } from '../../generated/prisma/client.js';
import type { OverResultStatus, PredictionBucket } from '../scoring/index.js';

export class PredictionSettlementConflictError extends Error {
  constructor(matchCycleId: string, inningsNumber: number, overNumber: number, detail: string) {
    super(
      `Conflicting settled prediction row for cycle=${matchCycleId} innings=${inningsNumber} over=${overNumber}: ${detail}`,
    );
    this.name = 'PredictionSettlementConflictError';
  }
}

export interface SettlementInput {
  matchCycleId: string;
  inningsNumber: number;
  overNumber: number;
  status: OverResultStatus;
  actualBucket: PredictionBucket | null;
  settledAt: Date;
}

export interface SettlementSummary {
  settledCount: number;
  voidedCount: number;
}

/**
 * Set-based, idempotent prediction settlement executed INSIDE the simulator's authoritative
 * delivery commit transaction (same transaction as `over_results` insert!).
 *
 * Guarantees:
 * - Zero N+1 row updates while holding the `matches FOR UPDATE` lock (single SQL UPDATE).
 * - Only rows currently in `status = 'PENDING'` are transitioned -> re-running settlement
 *   can never double-award points.
 * - Explicitly verifies existing SETTLED/VOIDED rows agree with the authoritative result,
 *   rolling back loudly if tampering or corruption is detected.
 */
export async function settlePredictionsForOver(
  tx: Prisma.TransactionClient,
  input: SettlementInput,
): Promise<SettlementSummary> {
  if (input.status === 'COMPLETED') {
    if (!input.actualBucket) {
      throw new Error(
        `COMPLETED over settlement requires actualBucket (cycle=${input.matchCycleId} inn=${input.inningsNumber} over=${input.overNumber})`,
      );
    }

    // 1. Set-based transition for all PENDING predictions of this exact cycle/innings/over.
    const updatedCount = await tx.$executeRaw`
      UPDATE predictions
      SET
        status = 'SETTLED'::"PredictionStatus",
        points_awarded = CASE
          WHEN bucket = ${input.actualBucket}::"PredictionBucket" THEN 10
          WHEN ${input.actualBucket}::"PredictionBucket" = '6-10'::"PredictionBucket"
            OR bucket = '6-10'::"PredictionBucket" THEN 3
          ELSE 0
        END,
        settled_at = ${input.settledAt}
      WHERE match_cycle_id = ${input.matchCycleId}::uuid
        AND innings_number = ${input.inningsNumber}::smallint
        AND over_number = ${input.overNumber}::smallint
        AND status = 'PENDING'::"PredictionStatus"
    `;

    // 2. Verify no previously settled/voided row disagrees with authoritative points/status.
    const conflicts = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM predictions
      WHERE match_cycle_id = ${input.matchCycleId}::uuid
        AND innings_number = ${input.inningsNumber}::smallint
        AND over_number = ${input.overNumber}::smallint
        AND status <> 'PENDING'::"PredictionStatus"
        AND (
          status <> 'SETTLED'::"PredictionStatus"
          OR points_awarded IS DISTINCT FROM (
            CASE
              WHEN bucket = ${input.actualBucket}::"PredictionBucket" THEN 10::smallint
              WHEN ${input.actualBucket}::"PredictionBucket" = '6-10'::"PredictionBucket"
                OR bucket = '6-10'::"PredictionBucket" THEN 3::smallint
              ELSE 0::smallint
            END
          )
        )
      LIMIT 1
    `;
    if (conflicts.length > 0) {
      throw new PredictionSettlementConflictError(
        input.matchCycleId,
        input.inningsNumber,
        input.overNumber,
        `existing row ${conflicts[0]!.id} disagrees with authoritative COMPLETED bucket ${input.actualBucket}`,
      );
    }

    return { settledCount: updatedCount, voidedCount: 0 };
  }

  // VOIDED (incomplete over): mark pending predictions VOIDED with 0 points.
  const voidedCount = await tx.$executeRaw`
    UPDATE predictions
    SET
      status = 'VOIDED'::"PredictionStatus",
      points_awarded = 0,
      settled_at = ${input.settledAt}
    WHERE match_cycle_id = ${input.matchCycleId}::uuid
      AND innings_number = ${input.inningsNumber}::smallint
      AND over_number = ${input.overNumber}::smallint
      AND status = 'PENDING'::"PredictionStatus"
  `;

  const conflicts = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM predictions
    WHERE match_cycle_id = ${input.matchCycleId}::uuid
      AND innings_number = ${input.inningsNumber}::smallint
      AND over_number = ${input.overNumber}::smallint
      AND status <> 'PENDING'::"PredictionStatus"
      AND (
        status <> 'VOIDED'::"PredictionStatus"
        OR points_awarded IS DISTINCT FROM 0::smallint
      )
    LIMIT 1
  `;
  if (conflicts.length > 0) {
    throw new PredictionSettlementConflictError(
      input.matchCycleId,
      input.inningsNumber,
      input.overNumber,
      `existing row ${conflicts[0]!.id} disagrees with authoritative VOIDED result`,
    );
  }

  return { settledCount: 0, voidedCount };
}

/**
 * Atomically voids PENDING predictions for overs that NEVER occurred when an innings or
 * match cycle ends early (e.g., team chased target in Over 10 after a fan predicted Over 11,
 * or batting side bowled out early).
 *
 * Rules:
 * - Does NOT fabricate `over_results` rows for overs that never happened.
 * - When only Innings 1 ends (`voidEntireCycle = false`), ONLY Innings 1 pending rows are
 *   voided — valid upcoming Innings 2 predictions remain untouched!
 * - When Innings 2 / the cycle ends (`voidEntireCycle = true`), ALL remaining pending rows
 *   belonging to that completed cycle are voided so zero predictions linger PENDING forever.
 * - Idempotent (`WHERE status = 'PENDING'`), zero points awarded, preserves history.
 */
export async function voidUnplayedPendingPredictions(
  tx: Prisma.TransactionClient,
  input: {
    matchCycleId: string;
    inningsNumber: number;
    voidEntireCycle: boolean;
    settledAt: Date;
  },
): Promise<number> {
  if (input.voidEntireCycle) {
    return tx.$executeRaw`
      UPDATE predictions
      SET
        status = 'VOIDED'::"PredictionStatus",
        points_awarded = 0,
        settled_at = ${input.settledAt}
      WHERE match_cycle_id = ${input.matchCycleId}::uuid
        AND status = 'PENDING'::"PredictionStatus"
    `;
  }

  return tx.$executeRaw`
    UPDATE predictions
    SET
      status = 'VOIDED'::"PredictionStatus",
      points_awarded = 0,
      settled_at = ${input.settledAt}
    WHERE match_cycle_id = ${input.matchCycleId}::uuid
      AND innings_number = ${input.inningsNumber}::smallint
      AND status = 'PENDING'::"PredictionStatus"
  `;
}
