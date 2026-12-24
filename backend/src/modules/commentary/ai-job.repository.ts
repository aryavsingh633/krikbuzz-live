import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import {
  buildCommentaryDedupeKey,
  type ClaimedCommentaryJob,
  type CommentaryJobPayload,
  type CommentaryQueueStats,
  type CommentaryRecord,
} from './commentary.types.js';

interface RawClaimedJobRow {
  id: string;
  dedupe_key: string;
  payload: CommentaryJobPayload;
  attempts: number;
  max_attempts: number;
  fencing_epoch: bigint;
  worker_id: string;
  lease_until: Date;
}

interface RawCommentaryRow {
  id: string;
  match_id: string;
  seq: bigint;
  ball_delivery_id: string;
  text: string;
  model: string;
  created_at: Date;
  cursor_ts: string;
}

/**
 * Enqueues an idempotent COMMENTARY job INSIDE the simulator delivery transaction.
 * - Uses `ON CONFLICT (dedupe_key) DO NOTHING` so retried/duplicate deliveries never duplicate jobs.
 * - Enforces `maxPendingBacklog` so disabled/throttled AI cannot create unbounded DB growth.
 * - Rolls back atomically if the delivery transaction fails (zero orphan jobs).
 */
export async function enqueueCommentaryJobInTx(
  tx: Prisma.TransactionClient,
  payload: CommentaryJobPayload,
  options: { maxAttempts: number; maxPendingBacklog: number },
): Promise<boolean> {
  const counts = await tx.$queryRaw<Array<{ cnt: bigint }>>`
    SELECT COUNT(*)::bigint AS cnt
    FROM ai_jobs
    WHERE job_type = 'COMMENTARY'
      AND status IN ('PENDING', 'PROCESSING')
  `;
  if ((counts[0]?.cnt ?? 0n) >= BigInt(options.maxPendingBacklog)) {
    return false;
  }

  const dedupeKey = buildCommentaryDedupeKey(payload.matchId, payload.seq);
  const inserted = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO ai_jobs (job_type, dedupe_key, payload, status, attempts, max_attempts)
    VALUES (
      'COMMENTARY',
      ${dedupeKey},
      ${JSON.stringify(payload)}::jsonb,
      'PENDING',
      0,
      ${options.maxAttempts}::smallint
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id
  `;
  return inserted.length > 0;
}

/**
 * Claims a bounded batch of due PENDING or expired-lease PROCESSING commentary jobs using
 * `FOR UPDATE SKIP LOCKED` inside a short transaction.
 *
 * All jobs in a single returned batch share the same `matchId` so unrelated matches can never
 * be mixed inside one AI prompt. Increments `fencing_epoch` on every claim so stale workers
 * whose leases expired can never overwrite a reclaimed job.
 */
export async function claimPendingCommentaryJobs(
  prisma: PrismaClient,
  options: { workerId: string; batchSize: number; leaseMs: number; matchId?: string },
): Promise<ClaimedCommentaryJob[]> {
  return prisma.$transaction(async (tx) => {
    let targetMatchId = options.matchId ?? null;
    if (!targetMatchId) {
      const firstCandidates = await tx.$queryRaw<Array<{ match_id: string | null }>>`
        SELECT payload->>'matchId' AS match_id
        FROM ai_jobs
        WHERE job_type = 'COMMENTARY'
          AND (
            (status = 'PENDING' AND run_after <= clock_timestamp())
            OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
          )
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `;
      targetMatchId = firstCandidates[0]?.match_id ?? null;
    }
    if (!targetMatchId) return [];

    const rows = await tx.$queryRaw<RawClaimedJobRow[]>`
      WITH candidate_ids AS (
        SELECT id
        FROM ai_jobs
        WHERE job_type = 'COMMENTARY'
          AND payload->>'matchId' = ${targetMatchId}
          AND (
            (status = 'PENDING' AND run_after <= clock_timestamp())
            OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
          )
        ORDER BY created_at ASC
        LIMIT ${options.batchSize}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ai_jobs j
      SET
        status = 'PROCESSING',
        worker_id = ${options.workerId},
        fencing_epoch = j.fencing_epoch + 1,
        lease_until = clock_timestamp() + (${options.leaseMs} * INTERVAL '1 millisecond'),
        attempts = j.attempts + 1
      FROM candidate_ids c
      WHERE j.id = c.id
      RETURNING
        j.id,
        j.dedupe_key,
        j.payload,
        j.attempts,
        j.max_attempts,
        j.fencing_epoch,
        j.worker_id,
        j.lease_until
    `;

    return rows.map((r) => ({
      id: r.id,
      dedupeKey: r.dedupe_key,
      payload: r.payload,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      fencingEpoch: r.fencing_epoch,
      workerId: r.worker_id,
      leaseUntil: r.lease_until,
    }));
  });
}

/**
 * Atomically marks a claimed job DONE and persists its validated AI commentary row.
 *
 * Ownership fencing: updates `ai_jobs` FIRST with `(id, worker_id, fencing_epoch, status='PROCESSING',
 * lease_until > clock_timestamp())`. If 0 rows update (lease expired or reclaimed by another
 * worker — even with the same worker_id!), returns `null` without writing `ai_commentary`.
 */
export async function completeCommentaryJobAndPersist(
  prisma: PrismaClient,
  options: {
    job: ClaimedCommentaryJob;
    workerId: string;
    text: string;
    model: string;
  },
): Promise<CommentaryRecord | null> {
  return prisma.$transaction(async (tx) => {
    const completed = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE ai_jobs
      SET
        status = 'DONE',
        lease_until = NULL,
        last_error = NULL,
        completed_at = clock_timestamp()
      WHERE id = ${options.job.id}::uuid
        AND worker_id = ${options.workerId}
        AND fencing_epoch = ${options.job.fencingEpoch}
        AND status = 'PROCESSING'
        AND lease_until > clock_timestamp()
      RETURNING id
    `;
    if (completed.length === 0) {
      return null;
    }

    const { payload } = options.job;
    const safeModel = options.model.slice(0, 100);
    const safeText = options.text.slice(0, 300);

    const inserted = await tx.$queryRaw<RawCommentaryRow[]>`
      INSERT INTO ai_commentary (match_id, seq, ball_delivery_id, text, model)
      VALUES (
        ${payload.matchId},
        ${BigInt(payload.seq)},
        ${payload.ballDeliveryId}::uuid,
        ${safeText},
        ${safeModel}
      )
      ON CONFLICT (match_id, seq) DO NOTHING
      RETURNING
        id,
        match_id,
        seq,
        ball_delivery_id,
        text,
        model,
        created_at,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    `;

    const row =
      inserted[0] ??
      (
        await tx.$queryRaw<RawCommentaryRow[]>`
          SELECT
            id,
            match_id,
            seq,
            ball_delivery_id,
            text,
            model,
            created_at,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
          FROM ai_commentary
          WHERE match_id = ${payload.matchId}
            AND seq = ${BigInt(payload.seq)}
          LIMIT 1
        `
      )[0];

    if (!row) return null;
    return {
      id: row.id,
      matchId: row.match_id,
      ballSeq: Number(row.seq),
      ballDeliveryId: row.ball_delivery_id,
      text: row.text,
      model: row.model,
      createdAt: row.cursor_ts,
      cursorTs: row.cursor_ts,
    };
  });
}

/**
 * Returns a job deferred by local AI budget/quota limits back to PENDING WITHOUT consuming
 * one of its retry attempts (since no provider call was ever made).
 * Ownership-fenced so stale workers cannot overwrite a reclaimed job.
 */
export async function deferCommentaryJobWithoutAttemptPenalty(
  prisma: PrismaClient,
  options: {
    job: ClaimedCommentaryJob;
    workerId: string;
    reason: string;
    backoffMs: number;
  },
): Promise<'DEFERRED' | 'STALE'> {
  const safeReason = options.reason.slice(0, 200);
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE ai_jobs
    SET
      status = 'PENDING',
      worker_id = NULL,
      lease_until = NULL,
      attempts = GREATEST(0, attempts - 1),
      last_error = ${safeReason},
      run_after = clock_timestamp() + (${Math.max(1_000, Math.round(options.backoffMs))} * INTERVAL '1 millisecond')
    WHERE id = ${options.job.id}::uuid
      AND worker_id = ${options.workerId}
      AND fencing_epoch = ${options.job.fencingEpoch}
      AND status = 'PROCESSING'
      AND lease_until > clock_timestamp()
    RETURNING id
  `;
  return rows.length === 0 ? 'STALE' : 'DEFERRED';
}

/**
 * Ownership-fenced retry or permanent failure update for a claimed commentary job.
 * Never overwrites a reclaimed job held by a newer `fencing_epoch`.
 */
export async function failOrRetryCommentaryJob(
  prisma: PrismaClient,
  options: {
    job: ClaimedCommentaryJob;
    workerId: string;
    errorCode: string;
    permanent: boolean;
    backoffMs: number;
  },
): Promise<'RETRIED' | 'FAILED' | 'STALE'> {
  const safeError = options.errorCode.slice(0, 200);
  const shouldFail = options.permanent || options.job.attempts >= options.job.maxAttempts;

  if (shouldFail) {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE ai_jobs
      SET
        status = 'FAILED',
        worker_id = NULL,
        lease_until = NULL,
        last_error = ${safeError}
      WHERE id = ${options.job.id}::uuid
        AND worker_id = ${options.workerId}
        AND fencing_epoch = ${options.job.fencingEpoch}
        AND status = 'PROCESSING'
        AND lease_until > clock_timestamp()
      RETURNING id
    `;
    return rows.length === 0 ? 'STALE' : 'FAILED';
  }

  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE ai_jobs
    SET
      status = 'PENDING',
      worker_id = NULL,
      lease_until = NULL,
      last_error = ${safeError},
      run_after = clock_timestamp() + (${Math.max(500, Math.round(options.backoffMs))} * INTERVAL '1 millisecond')
    WHERE id = ${options.job.id}::uuid
      AND worker_id = ${options.workerId}
      AND fencing_epoch = ${options.job.fencingEpoch}
      AND status = 'PROCESSING'
      AND lease_until > clock_timestamp()
    RETURNING id
  `;
  return rows.length === 0 ? 'STALE' : 'RETRIED';
}

export interface PendingBatchReadiness {
  dueCount: number;
  oldestDueAgeMs: number;
  expiredProcessingCount: number;
}

/**
 * Checks whether enough commentary jobs are due to form a batch (`batchSize`) OR whether
 * the oldest waiting job has exceeded `batchWaitMs` (or an expired lease needs recovery).
 */
export async function getPendingCommentaryBatchReadiness(
  prisma: PrismaClient,
): Promise<PendingBatchReadiness> {
  const rows = await prisma.$queryRaw<
    Array<{
      due_count: bigint;
      oldest_due_age_ms: number | null;
      expired_count: bigint;
    }>
  >`
    SELECT
      COUNT(*) FILTER (WHERE status = 'PENDING' AND run_after <= clock_timestamp())::bigint AS due_count,
      (EXTRACT(EPOCH FROM (clock_timestamp() - MIN(created_at) FILTER (WHERE status = 'PENDING' AND run_after <= clock_timestamp()))) * 1000)::float8
        AS oldest_due_age_ms,
      COUNT(*) FILTER (WHERE status = 'PROCESSING' AND lease_until < clock_timestamp())::bigint AS expired_count
    FROM ai_jobs
    WHERE job_type = 'COMMENTARY'
  `;
  const r = rows[0];
  return {
    dueCount: Number(r?.due_count ?? 0n),
    oldestDueAgeMs: r?.oldest_due_age_ms !== null && r?.oldest_due_age_ms !== undefined ? r.oldest_due_age_ms : 0,
    expiredProcessingCount: Number(r?.expired_count ?? 0n),
  };
}

export async function getCommentaryQueueStats(prisma: PrismaClient): Promise<CommentaryQueueStats> {
  const rows = await prisma.$queryRaw<
    Array<{
      pending: bigint;
      processing: bigint;
      done: bigint;
      failed: bigint;
      oldest_pending_age_sec: number | null;
    }>
  >`
    SELECT
      COUNT(*) FILTER (WHERE status = 'PENDING')::bigint AS pending,
      COUNT(*) FILTER (WHERE status = 'PROCESSING')::bigint AS processing,
      COUNT(*) FILTER (WHERE status = 'DONE')::bigint AS done,
      COUNT(*) FILTER (WHERE status = 'FAILED')::bigint AS failed,
      EXTRACT(EPOCH FROM (clock_timestamp() - MIN(created_at) FILTER (WHERE status = 'PENDING')))::float8
        AS oldest_pending_age_sec
    FROM ai_jobs
    WHERE job_type = 'COMMENTARY'
  `;
  const row = rows[0];
  return {
    pending: Number(row?.pending ?? 0n),
    processing: Number(row?.processing ?? 0n),
    done: Number(row?.done ?? 0n),
    failed: Number(row?.failed ?? 0n),
    oldestPendingAgeSec:
      row?.oldest_pending_age_sec !== null && row?.oldest_pending_age_sec !== undefined
        ? Number(row.oldest_pending_age_sec.toFixed(1))
        : null,
  };
}

/**
 * Fetches persisted commentary created at/after a timestamp (supports WS reconciliation recovery
 * even for older balls whose commentary completed after newer balls' commentary!).
 */
export async function fetchCommentaryUpdatedSince(
  prisma: PrismaClient,
  matchId: string,
  sinceCursorTs: string | null,
  limit: number,
): Promise<CommentaryRecord[]> {
  const rows = sinceCursorTs
    ? await prisma.$queryRaw<RawCommentaryRow[]>`
        SELECT
          id,
          match_id,
          seq,
          ball_delivery_id,
          text,
          model,
          created_at,
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
        FROM ai_commentary
        WHERE match_id = ${matchId}
          AND created_at >= ${sinceCursorTs}::timestamptz
        ORDER BY created_at ASC, seq ASC
        LIMIT ${limit}
      `
    : await prisma.$queryRaw<RawCommentaryRow[]>`
        SELECT
          id,
          match_id,
          seq,
          ball_delivery_id,
          text,
          model,
          created_at,
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
        FROM ai_commentary
        WHERE match_id = ${matchId}
        ORDER BY created_at ASC, seq ASC
        LIMIT ${limit}
      `;

  return rows.map((r) => ({
    id: r.id,
    matchId: r.match_id,
    ballSeq: Number(r.seq),
    ballDeliveryId: r.ball_delivery_id,
    text: r.text,
    model: r.model,
    createdAt: r.cursor_ts,
    cursorTs: r.cursor_ts,
  }));
}

export async function getLatestCommentaryCursorTs(
  prisma: PrismaClient,
  matchId: string,
): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ cursor_ts: string }>>`
    SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    FROM ai_commentary
    WHERE match_id = ${matchId}
    ORDER BY created_at DESC, seq DESC
    LIMIT 1
  `;
  return rows[0]?.cursor_ts ?? null;
}

export async function fetchCommentarySinceSeq(
  prisma: PrismaClient,
  matchId: string,
  afterSeq: bigint,
  limit: number,
): Promise<CommentaryRecord[]> {
  const rows = await prisma.$queryRaw<RawCommentaryRow[]>`
    SELECT
      id,
      match_id,
      seq,
      ball_delivery_id,
      text,
      model,
      created_at,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    FROM ai_commentary
    WHERE match_id = ${matchId}
      AND seq > ${afterSeq}
    ORDER BY seq ASC
    LIMIT ${limit}
  `;
  return rows.map((r) => ({
    id: r.id,
    matchId: r.match_id,
    ballSeq: Number(r.seq),
    ballDeliveryId: r.ball_delivery_id,
    text: r.text,
    model: r.model,
    createdAt: r.cursor_ts,
    cursorTs: r.cursor_ts,
  }));
}
