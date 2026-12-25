import type { PrismaClient } from '../../generated/prisma/client.js';

export type RecoveryScope = 'quota' | 'validation' | 'expired' | 'all';

export interface RecoveryClassificationCounts {
  quotaFailed: number;
  validationFailed: number;
  expiredProcessing: number;
  permanentFailed: number;
  alreadyHasOutput: number;
}

export interface RecoveryPlanResult {
  dryRun: boolean;
  scope: RecoveryScope;
  limit: number;
  before: RecoveryClassificationCounts;
  recovered: {
    quotaFailed: number;
    validationFailed: number;
    expiredProcessing: number;
  };
}

/**
 * Classifies and safely recovers historical `ai_jobs` rows without deleting data or
 * overwriting existing canonical `ai_commentary` / `innings_summaries` rows.
 *
 * Categories:
 * - `quotaFailed`: terminal `FAILED` rows whose `last_error` starts with `BUDGET_` (safe retry).
 * - `validationFailed`: terminal `FAILED` rows whose `last_error` starts with `VALIDATION_`
 *   (retry only after validator fixes are deployed).
 * - `expiredProcessing`: stranded `PROCESSING` rows with `lease_until < clock_timestamp()`.
 * - `permanentFailed`: configuration/format/payload errors (`AI_NOT_CONFIGURED`, etc.) — never
 *   automatically retried.
 */
export async function inspectAiJobRecovery(
  prisma: PrismaClient,
  matchId?: string,
): Promise<RecoveryClassificationCounts> {
  const rows = await prisma.$queryRaw<
    Array<{
      quota_failed: bigint;
      validation_failed: bigint;
      expired_processing: bigint;
      permanent_failed: bigint;
      already_has_output: bigint;
    }>
  >`
    WITH scoped AS (
      SELECT
        j.id,
        j.job_type,
        j.status,
        j.last_error,
        j.lease_until,
        CASE
          WHEN j.job_type = 'COMMENTARY' THEN EXISTS (
            SELECT 1 FROM ai_commentary c
            WHERE c.match_id = j.payload->>'matchId'
              AND c.seq = NULLIF(j.payload->>'seq', '')::bigint
          )
          WHEN j.job_type = 'INNINGS_SUMMARY' THEN EXISTS (
            SELECT 1 FROM innings_summaries s
            WHERE s.innings_id = NULLIF(j.payload->>'inningsId', '')::uuid
          )
          ELSE FALSE
        END AS has_output
      FROM ai_jobs j
      WHERE (${matchId ?? null}::text IS NULL OR j.payload->>'matchId' = ${matchId ?? null})
    )
    SELECT
      COUNT(*) FILTER (WHERE status = 'FAILED' AND NOT has_output AND last_error LIKE 'BUDGET_%')::bigint AS quota_failed,
      COUNT(*) FILTER (WHERE status = 'FAILED' AND NOT has_output AND last_error LIKE 'VALIDATION_%')::bigint AS validation_failed,
      COUNT(*) FILTER (WHERE status = 'PROCESSING' AND NOT has_output AND lease_until < clock_timestamp())::bigint AS expired_processing,
      COUNT(*) FILTER (
        WHERE status = 'FAILED' AND NOT has_output
          AND COALESCE(last_error, '') NOT LIKE 'BUDGET_%'
          AND COALESCE(last_error, '') NOT LIKE 'VALIDATION_%'
      )::bigint AS permanent_failed,
      COUNT(*) FILTER (WHERE status IN ('FAILED', 'PROCESSING') AND has_output)::bigint AS already_has_output
    FROM scoped
  `;
  const r = rows[0];
  return {
    quotaFailed: Number(r?.quota_failed ?? 0n),
    validationFailed: Number(r?.validation_failed ?? 0n),
    expiredProcessing: Number(r?.expired_processing ?? 0n),
    permanentFailed: Number(r?.permanent_failed ?? 0n),
    alreadyHasOutput: Number(r?.already_has_output ?? 0n),
  };
}

export async function recoverHistoricalAiJobs(
  prisma: PrismaClient,
  options: {
    scope?: RecoveryScope;
    limit?: number;
    dryRun?: boolean;
    matchId?: string;
  } = {},
): Promise<RecoveryPlanResult> {
  const scope = options.scope ?? 'quota';
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const dryRun = options.dryRun ?? true;
  const before = await inspectAiJobRecovery(prisma, options.matchId);

  if (dryRun) {
    return {
      dryRun: true,
      scope,
      limit,
      before,
      recovered: { quotaFailed: 0, validationFailed: 0, expiredProcessing: 0 },
    };
  }

  let quotaFailed = 0;
  let validationFailed = 0;
  let expiredProcessing = 0;

  await prisma.$transaction(async (tx) => {
    if (scope === 'quota' || scope === 'all') {
      const updated = await tx.$executeRaw`
        WITH candidates AS (
          SELECT j.id
          FROM ai_jobs j
          WHERE j.status = 'FAILED'
            AND j.last_error LIKE 'BUDGET_%'
            AND (${options.matchId ?? null}::text IS NULL OR j.payload->>'matchId' = ${options.matchId ?? null})
            AND NOT (
              (j.job_type = 'COMMENTARY' AND EXISTS (
                SELECT 1 FROM ai_commentary c
                WHERE c.match_id = j.payload->>'matchId'
                  AND c.seq = NULLIF(j.payload->>'seq', '')::bigint
              ))
              OR (j.job_type = 'INNINGS_SUMMARY' AND EXISTS (
                SELECT 1 FROM innings_summaries s
                WHERE s.innings_id = NULLIF(j.payload->>'inningsId', '')::uuid
              ))
            )
          ORDER BY j.created_at ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE ai_jobs j
        SET
          status = 'PENDING',
          attempts = 0,
          worker_id = NULL,
          lease_until = NULL,
          completed_at = NULL,
          last_error = 'RECOVERED_QUOTA_FAILURE',
          run_after = clock_timestamp()
        FROM candidates c
        WHERE j.id = c.id
      `;
      quotaFailed = Number(updated);
    }

    if (scope === 'validation' || scope === 'all') {
      const updated = await tx.$executeRaw`
        WITH candidates AS (
          SELECT j.id
          FROM ai_jobs j
          WHERE j.status = 'FAILED'
            AND j.last_error LIKE 'VALIDATION_%'
            AND (${options.matchId ?? null}::text IS NULL OR j.payload->>'matchId' = ${options.matchId ?? null})
            AND NOT (
              (j.job_type = 'COMMENTARY' AND EXISTS (
                SELECT 1 FROM ai_commentary c
                WHERE c.match_id = j.payload->>'matchId'
                  AND c.seq = NULLIF(j.payload->>'seq', '')::bigint
              ))
              OR (j.job_type = 'INNINGS_SUMMARY' AND EXISTS (
                SELECT 1 FROM innings_summaries s
                WHERE s.innings_id = NULLIF(j.payload->>'inningsId', '')::uuid
              ))
            )
          ORDER BY j.created_at ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE ai_jobs j
        SET
          status = 'PENDING',
          attempts = 0,
          worker_id = NULL,
          lease_until = NULL,
          completed_at = NULL,
          last_error = 'RECOVERED_VALIDATION_FAILURE',
          run_after = clock_timestamp()
        FROM candidates c
        WHERE j.id = c.id
      `;
      validationFailed = Number(updated);
    }

    if (scope === 'expired' || scope === 'all') {
      const updated = await tx.$executeRaw`
        WITH candidates AS (
          SELECT j.id
          FROM ai_jobs j
          WHERE j.status = 'PROCESSING'
            AND j.lease_until < clock_timestamp()
            AND (${options.matchId ?? null}::text IS NULL OR j.payload->>'matchId' = ${options.matchId ?? null})
            AND NOT (
              (j.job_type = 'COMMENTARY' AND EXISTS (
                SELECT 1 FROM ai_commentary c
                WHERE c.match_id = j.payload->>'matchId'
                  AND c.seq = NULLIF(j.payload->>'seq', '')::bigint
              ))
              OR (j.job_type = 'INNINGS_SUMMARY' AND EXISTS (
                SELECT 1 FROM innings_summaries s
                WHERE s.innings_id = NULLIF(j.payload->>'inningsId', '')::uuid
              ))
            )
          ORDER BY j.created_at ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE ai_jobs j
        SET
          status = 'PENDING',
          attempts = GREATEST(0, j.attempts - 1),
          worker_id = NULL,
          lease_until = NULL,
          last_error = 'RECOVERED_EXPIRED_LEASE',
          run_after = clock_timestamp()
        FROM candidates c
        WHERE j.id = c.id
      `;
      expiredProcessing = Number(updated);
    }
  });

  return {
    dryRun: false,
    scope,
    limit,
    before,
    recovered: { quotaFailed, validationFailed, expiredProcessing },
  };
}
