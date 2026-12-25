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

export const DEFERRED_BACKLOG_ERROR = 'DEFERRED_BACKLOG_PRESSURE';

/**
 * Enqueues an idempotent COMMENTARY job INSIDE the simulator delivery transaction.
 *
 * Deadlock-free lock ordering DAG across commentary job writers:
 *   1. `matches` row lock (`FOR UPDATE`, acquired by simulator delivery tx only)
 *   2. `pg_advisory_xact_lock(hashtext('ai_comm_reconcile:<matchId>'))`
 *      (acquired by both `enqueueCommentaryJobInTx` and `reconcileDeferredCommentaryJobs`)
 *   3. `ai_jobs` row locks
 * Note: `claimReadyCommentaryBatchAtomic()` acquires the separate `ai_comm_batch:<matchId>` lock
 * and never locks `matches` or `ai_comm_reconcile:<matchId>`, so no lock cycle is possible.
 *
 * Exact durable eligibility tracking (ZERO schema migration required):
 * - When active queue depth (`PROCESSING` + non-deferred `PENDING`) is below `maxPendingBacklog`,
 *   inserts a normal immediately-runnable `PENDING` row.
 * - When active queue depth hits `maxPendingBacklog`, STILL persists a durable deferred `PENDING`
 *   row marked `last_error = 'DEFERRED_BACKLOG_PRESSURE'` with a far-future `run_after` timestamp!
 *   Workers NEVER claim deferred rows until `reconcileDeferredCommentaryJobs()` promotes them as
 *   headroom opens — so:
 *     - Eligibility survives restarts, simulator failovers, and enable/disable toggles.
 *     - Disabled-era deliveries (no row inserted) are never accidentally backfilled.
 *     - Backlog limits never silently discard eligible deliveries.
 * - Rolls back atomically if the delivery transaction fails (zero orphan jobs).
 */
export async function enqueueCommentaryJobInTx(
  tx: Prisma.TransactionClient,
  payload: CommentaryJobPayload,
  options: { maxAttempts: number; maxPendingBacklog: number },
): Promise<boolean> {
  // Serialize active-backlog checks with `reconcileDeferredCommentaryJobs()` for this match
  // so concurrent simulator enqueue + worker promotion can never overshoot `maxPendingBacklog`.
  const reconcileLockKey = `ai_comm_reconcile:${payload.matchId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${reconcileLockKey}))`;

  const counts = await tx.$queryRaw<Array<{ cnt: bigint }>>`
    SELECT COUNT(*)::bigint AS cnt
    FROM ai_jobs
    WHERE job_type = 'COMMENTARY'
      AND payload->>'matchId' = ${payload.matchId}
      AND (
        status = 'PROCESSING'
        OR (status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR})
      )
  `;
  const isDeferred = (counts[0]?.cnt ?? 0n) >= BigInt(options.maxPendingBacklog);
  const dedupeKey = buildCommentaryDedupeKey(payload.matchId, payload.seq);

  if (isDeferred) {
    await tx.$executeRaw`
      INSERT INTO ai_jobs (job_type, dedupe_key, payload, status, attempts, max_attempts, last_error, run_after)
      VALUES (
        'COMMENTARY',
        ${dedupeKey},
        ${JSON.stringify(payload)}::jsonb,
        'PENDING',
        0,
        ${options.maxAttempts}::smallint,
        ${DEFERRED_BACKLOG_ERROR},
        clock_timestamp() + INTERVAL '365 days'
      )
      ON CONFLICT (dedupe_key) DO NOTHING
    `;
    return false;
  }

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
            (status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR} AND run_after <= clock_timestamp())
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
            (status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR} AND run_after <= clock_timestamp())
            OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
          )
        ORDER BY
          CASE WHEN status = 'PROCESSING' THEN 0 ELSE 1 END ASC,
          created_at ASC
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
 * Atomically evaluates batch readiness AND claims the full batch inside ONE transaction guarded
 * by a PostgreSQL advisory transaction lock (`ai_comm_batch:<matchId>`).
 *
 * Why this prevents multi-instance batch splitting:
 * Without this lock, Worker A and Worker B polling simultaneously could both see `dueCount=5`
 * and race to split one ready batch into partial `2` and `3` ball requests, doubling RPM and
 * system-prompt token spend. With the lock, exactly ONE worker claims the full ready batch;
 * if the batch is still forming (`dueCount < batchSize` and `oldestDueAgeMs < batchWaitMs`),
 * neither worker flushes early.
 *
 * Optional `preferRecent`: when catching up from a large backlog (`dueCount > batchSize * 2`),
 * alternating `preferRecent=true` serves fresh live balls quickly while regular FIFO ticks
 * ensure older eligible deliveries are never permanently starved.
 *
 * NEVER holds any DB transaction or advisory lock across external AI requests.
 */
export async function claimReadyCommentaryBatchAtomic(
  prisma: PrismaClient,
  options: {
    workerId: string;
    batchSize: number;
    batchWaitMs: number;
    leaseMs: number;
    matchId?: string;
    preferRecent?: boolean;
  },
): Promise<{ jobs: ClaimedCommentaryJob[]; oldestDueAgeMs: number; expiredRecovered: number }> {
  const lockKey = `ai_comm_batch:${options.matchId ?? 'all'}`;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

    const readinessRows = options.matchId
      ? await tx.$queryRaw<
          Array<{ due_count: bigint; oldest_due_age_ms: number | null; expired_count: bigint }>
        >`
          SELECT
            COUNT(*) FILTER (WHERE status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR} AND run_after <= clock_timestamp())::bigint AS due_count,
            (EXTRACT(EPOCH FROM (clock_timestamp() - MIN(created_at) FILTER (WHERE status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR} AND run_after <= clock_timestamp()))) * 1000)::float8
              AS oldest_due_age_ms,
            COUNT(*) FILTER (WHERE status = 'PROCESSING' AND lease_until < clock_timestamp())::bigint AS expired_count
          FROM ai_jobs
          WHERE job_type = 'COMMENTARY'
            AND payload->>'matchId' = ${options.matchId}
        `
      : await tx.$queryRaw<
          Array<{ due_count: bigint; oldest_due_age_ms: number | null; expired_count: bigint }>
        >`
          SELECT
            COUNT(*) FILTER (WHERE status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR} AND run_after <= clock_timestamp())::bigint AS due_count,
            (EXTRACT(EPOCH FROM (clock_timestamp() - MIN(created_at) FILTER (WHERE status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR} AND run_after <= clock_timestamp()))) * 1000)::float8
              AS oldest_due_age_ms,
            COUNT(*) FILTER (WHERE status = 'PROCESSING' AND lease_until < clock_timestamp())::bigint AS expired_count
          FROM ai_jobs
          WHERE job_type = 'COMMENTARY'
        `;

    const r = readinessRows[0];
    const dueCount = Number(r?.due_count ?? 0n);
    const oldestDueAgeMs = r?.oldest_due_age_ms ?? 0;
    const expiredCount = Number(r?.expired_count ?? 0n);

    const ready =
      expiredCount > 0 ||
      dueCount >= options.batchSize ||
      (dueCount > 0 && oldestDueAgeMs >= options.batchWaitMs);
    if (!ready) {
      return { jobs: [], oldestDueAgeMs, expiredRecovered: 0 };
    }

    let targetMatchId = options.matchId ?? null;
    if (!targetMatchId) {
      const firstCandidates = await tx.$queryRaw<Array<{ match_id: string | null }>>`
        SELECT payload->>'matchId' AS match_id
        FROM ai_jobs
        WHERE job_type = 'COMMENTARY'
          AND (
            (status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR} AND run_after <= clock_timestamp())
            OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
          )
        ORDER BY
          CASE WHEN status = 'PROCESSING' THEN 0 ELSE 1 END ASC,
          created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `;
      targetMatchId = firstCandidates[0]?.match_id ?? null;
    }
    if (!targetMatchId) {
      return { jobs: [], oldestDueAgeMs, expiredRecovered: 0 };
    }

    const useRecentFirst = Boolean(options.preferRecent && expiredCount === 0 && dueCount > options.batchSize * 2);
    const rows = useRecentFirst
      ? await tx.$queryRaw<RawClaimedJobRow[]>`
          WITH candidate_ids AS (
            SELECT id
            FROM ai_jobs
            WHERE job_type = 'COMMENTARY'
              AND payload->>'matchId' = ${targetMatchId}
              AND status = 'PENDING'
              AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR}
              AND run_after <= clock_timestamp()
            ORDER BY created_at DESC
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
            j.id, j.dedupe_key, j.payload, j.attempts, j.max_attempts,
            j.fencing_epoch, j.worker_id, j.lease_until
        `
      : await tx.$queryRaw<RawClaimedJobRow[]>`
          WITH candidate_ids AS (
            SELECT id
            FROM ai_jobs
            WHERE job_type = 'COMMENTARY'
              AND payload->>'matchId' = ${targetMatchId}
              AND (
                (status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR} AND run_after <= clock_timestamp())
                OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
              )
            ORDER BY
              CASE WHEN status = 'PROCESSING' THEN 0 ELSE 1 END ASC,
              created_at ASC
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
            j.id, j.dedupe_key, j.payload, j.attempts, j.max_attempts,
            j.fencing_epoch, j.worker_id, j.lease_until
        `;

    // Return claimed rows sorted ascending by seq for readable logs and deterministic prompt order.
    const jobs = rows
      .map((row) => ({
        id: row.id,
        dedupeKey: row.dedupe_key,
        payload: row.payload,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        fencingEpoch: row.fencing_epoch,
        workerId: row.worker_id,
        leaseUntil: row.lease_until,
      }))
      .sort((a, b) => a.payload.seq - b.payload.seq);

    return { jobs, oldestDueAgeMs, expiredRecovered: expiredCount };
  });
}

/**
 * Durable restart-safe backlog reconciliation promoting `DEFERRED_BACKLOG_PRESSURE` `ai_jobs`
 * rows into the active queue strictly as headroom opens under `maxPendingBacklog`.
 *
 * Unlike timestamp-window (`eligibleSince`) scans:
 * - Every eligible delivery has a permanent `ai_jobs` row written inside its delivery transaction.
 * - Survives server restarts, simulator leader failover, and commentary enable/disable toggles.
 * - Disabled-era deliveries (no row created) are NEVER accidentally backfilled.
 * - Protected by a short PostgreSQL advisory transaction lock (`ai_comm_reconcile:<matchId>`)
 *   so multiple backend instances never over-promote past `maxPendingBacklog`.
 */
export async function reconcileDeferredCommentaryJobs(
  prisma: PrismaClient,
  options: {
    matchId: string;
    maxPendingBacklog: number;
    limit?: number;
  },
): Promise<{ promoted: number; deferredBacklogCount: number }> {
  const safeLimit = Math.max(1, Math.min(100, options.limit ?? 10));
  const lockKey = `ai_comm_reconcile:${options.matchId}`;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

    // Split active vs deferred counts so PostgreSQL uses BOTH partial indexes:
    // - ai_jobs_runnable_queue_idx for active_cnt (O(active))
    // - ai_jobs_deferred_backlog_idx for deferred_cnt / promotion (O(log N + LIMIT))
    const activeRows = await tx.$queryRaw<Array<{ active_cnt: bigint }>>`
      SELECT COUNT(*)::bigint AS active_cnt
      FROM ai_jobs
      WHERE job_type = 'COMMENTARY'
        AND payload->>'matchId' = ${options.matchId}
        AND (
          status = 'PROCESSING'
          OR (status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR})
        )
    `;
    const activeCount = Number(activeRows[0]?.active_cnt ?? 0n);
    const headroom = Math.max(0, options.maxPendingBacklog - activeCount);
    if (headroom === 0) {
      const defRows = await tx.$queryRaw<Array<{ cnt: bigint }>>`
        SELECT COUNT(*)::bigint AS cnt
        FROM ai_jobs
        WHERE job_type = 'COMMENTARY'
          AND status = 'PENDING'
          AND last_error = ${DEFERRED_BACKLOG_ERROR}
          AND payload->>'matchId' = ${options.matchId}
      `;
      return { promoted: 0, deferredBacklogCount: Number(defRows[0]?.cnt ?? 0n) };
    }

    const deferredPeek = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM ai_jobs
      WHERE job_type = 'COMMENTARY'
        AND status = 'PENDING'
        AND last_error = ${DEFERRED_BACKLOG_ERROR}
        AND payload->>'matchId' = ${options.matchId}
      ORDER BY created_at ASC
      LIMIT 1
    `;
    if (deferredPeek.length === 0) {
      return { promoted: 0, deferredBacklogCount: 0 };
    }

    const promoteLimit = Math.min(safeLimit, headroom);
    await tx.$executeRaw`
      UPDATE ai_jobs j
      SET status = 'DONE', last_error = NULL, completed_at = clock_timestamp()
      WHERE j.job_type = 'COMMENTARY'
        AND j.status = 'PENDING'
        AND j.last_error = ${DEFERRED_BACKLOG_ERROR}
        AND j.payload->>'matchId' = ${options.matchId}
        AND EXISTS (
          SELECT 1 FROM ai_commentary c
          WHERE c.match_id = j.payload->>'matchId'
            AND c.seq = NULLIF(j.payload->>'seq', '')::bigint
        )
    `;

    const promotedRows = await tx.$queryRaw<Array<{ id: string }>>`
      WITH candidates AS (
        SELECT id
        FROM ai_jobs
        WHERE job_type = 'COMMENTARY'
          AND status = 'PENDING'
          AND last_error = ${DEFERRED_BACKLOG_ERROR}
          AND payload->>'matchId' = ${options.matchId}
        ORDER BY created_at ASC
        LIMIT ${promoteLimit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ai_jobs j
      SET
        last_error = 'RECOVERED_FROM_BACKLOG',
        run_after = clock_timestamp()
      FROM candidates c
      WHERE j.id = c.id
      RETURNING j.id
    `;
    const promoted = promotedRows.length;
    const remainingRows = await tx.$queryRaw<Array<{ cnt: bigint }>>`
      SELECT COUNT(*)::bigint AS cnt
      FROM ai_jobs
      WHERE job_type = 'COMMENTARY'
        AND status = 'PENDING'
        AND last_error = ${DEFERRED_BACKLOG_ERROR}
        AND payload->>'matchId' = ${options.matchId}
    `;
    return { promoted, deferredBacklogCount: Number(remainingRows[0]?.cnt ?? 0n) };
  });
}

/**
 * Legacy wrapper preserved for callers reconciling by `sinceCreatedAt` — prefers durable
 * `reconcileDeferredCommentaryJobs()` first, then backfills any truly missing eligible rows.
 */
export async function reconcileMissingCommentaryJobs(
  prisma: PrismaClient,
  options: {
    matchId: string;
    sinceCreatedAt?: Date;
    maxAttempts: number;
    maxPendingBacklog: number;
    limit?: number;
  },
): Promise<{ recovered: number; deferredBacklogCount: number }> {
  const promotedRes = await reconcileDeferredCommentaryJobs(prisma, {
    matchId: options.matchId,
    maxPendingBacklog: options.maxPendingBacklog,
    limit: options.limit,
  });
  if (!options.sinceCreatedAt) {
    return {
      recovered: promotedRes.promoted,
      deferredBacklogCount: promotedRes.deferredBacklogCount,
    };
  }
  const sinceCreatedAt = options.sinceCreatedAt;
  const safeLimit = Math.max(1, Math.min(50, (options.limit ?? 10) - promotedRes.promoted));
  if (safeLimit <= 0) {
    return {
      recovered: promotedRes.promoted,
      deferredBacklogCount: promotedRes.deferredBacklogCount,
    };
  }
  return prisma.$transaction(async (tx) => {
    const reconcileLockKey = `ai_comm_reconcile:${options.matchId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${reconcileLockKey}))`;

    const activeRows = await tx.$queryRaw<Array<{ cnt: bigint }>>`
      SELECT COUNT(*)::bigint AS cnt
      FROM ai_jobs
      WHERE job_type = 'COMMENTARY'
        AND payload->>'matchId' = ${options.matchId}
        AND (
          status = 'PROCESSING'
          OR (status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR})
        )
    `;
    const activeCount = Number(activeRows[0]?.cnt ?? 0n);
    const headroom = Math.max(0, options.maxPendingBacklog - activeCount);
    if (headroom === 0) {
      return {
        recovered: promotedRes.promoted,
        deferredBacklogCount: promotedRes.deferredBacklogCount,
      };
    }

    const fetchLimit = Math.min(safeLimit, headroom);
    const missing = await tx.$queryRaw<
      Array<{
        id: string;
        match_id: string;
        seq: bigint;
        cycle_number: number;
        innings_number: number;
        over_number: number;
        legal_ball_in_over: number;
        delivery_index_in_over: number;
        is_legal: boolean;
        batting_team_code: string;
        bowling_team_code: string;
        batter_name: string;
        non_striker_name: string;
        bowler_name: string;
        dismissed_name: string | null;
        batting_runs: number;
        extra_type: CommentaryJobPayload['extraType'];
        extra_runs: number;
        total_runs: number;
        is_boundary: boolean;
        is_wicket: boolean;
        wicket_type: string | null;
        score_runs_after: number;
        score_wickets_after: number;
        legal_balls_after: number;
        target_runs: number | null;
        event_code: string;
        team_a_id: string;
        team_b_id: string;
      }>
    >`
      SELECT
        b.id, b.match_id, b.seq, mc.cycle_number, b.innings_number,
        b.over_number, b.legal_ball_in_over, b.delivery_index_in_over, b.is_legal,
        bt.code AS batting_team_code, bwt.code AS bowling_team_code,
        bat.name AS batter_name, ns.name AS non_striker_name, bowl.name AS bowler_name,
        dis.name AS dismissed_name,
        b.batting_runs, b.extra_type, b.extra_runs, b.total_runs,
        b.is_boundary, b.is_wicket, b.wicket_type,
        b.score_runs_after, b.score_wickets_after, b.legal_balls_after,
        i.target_runs, b.event_code, m.team_a_id, m.team_b_id
      FROM ball_deliveries b
      JOIN innings i ON i.id = b.innings_id
      JOIN match_cycles mc ON mc.id = b.match_cycle_id
      JOIN matches m ON m.id = b.match_id
      JOIN teams bt ON bt.id = i.batting_team_id
      JOIN teams bwt ON bwt.id = i.bowling_team_id
      JOIN players bat ON bat.id = b.batter_id
      JOIN players ns ON ns.id = b.non_striker_id
      JOIN players bowl ON bowl.id = b.bowler_id
      LEFT JOIN players dis ON dis.id = b.dismissed_player_id
      LEFT JOIN ai_jobs j
        ON j.job_type = 'COMMENTARY'
       AND j.dedupe_key = 'commentary:' || b.match_id || ':' || b.seq::text
      LEFT JOIN ai_commentary c
        ON c.match_id = b.match_id AND c.seq = b.seq
      WHERE b.match_id = ${options.matchId}
        AND b.created_at >= ${sinceCreatedAt}
        AND j.id IS NULL
        AND c.id IS NULL
      ORDER BY b.seq DESC
      LIMIT ${fetchLimit}
    `;
    if (missing.length === 0) {
      return {
        recovered: promotedRes.promoted,
        deferredBacklogCount: promotedRes.deferredBacklogCount,
      };
    }

    const first = missing[0]!;
    const squadRows = await tx.$queryRaw<Array<{ name: string }>>`
      SELECT name FROM players WHERE team_id IN (${first.team_a_id}::uuid, ${first.team_b_id}::uuid)
    `;
    const allSquad = squadRows.map((s) => s.name);

    let insertedCount = 0;
    for (const d of missing) {
      const allowedSet = new Set(
        [d.batter_name, d.non_striker_name, d.bowler_name, d.dismissed_name].filter(Boolean),
      );
      const completedOvers = Math.floor(d.legal_balls_after / 6);
      const ballInCompleted = d.legal_balls_after % 6;
      const payload: CommentaryJobPayload = {
        matchId: d.match_id,
        ballDeliveryId: d.id,
        seq: Number(d.seq),
        cycleNumber: d.cycle_number,
        inningsNumber: d.innings_number,
        overNumber: d.over_number,
        ballInOver: d.legal_ball_in_over,
        deliveryIndexInOver: d.delivery_index_in_over,
        overNotation: `${completedOvers}.${ballInCompleted}`,
        isLegal: d.is_legal,
        battingTeamCode: d.batting_team_code,
        bowlingTeamCode: d.bowling_team_code,
        batter: d.batter_name,
        nonStriker: d.non_striker_name,
        bowler: d.bowler_name,
        battingRuns: d.batting_runs,
        extraType: d.extra_type,
        extraRuns: d.extra_runs,
        totalRuns: d.total_runs,
        isBoundary: d.is_boundary,
        isWicket: d.is_wicket,
        wicketType: d.wicket_type,
        dismissedPlayer: d.dismissed_name,
        scoreRunsAfter: d.score_runs_after,
        scoreWicketsAfter: d.score_wickets_after,
        legalBallsAfter: d.legal_balls_after,
        targetRuns: d.target_runs,
        eventCode: d.event_code,
        otherSquadNames: allSquad.filter((n) => !allowedSet.has(n)),
      };
      const dedupeKey = buildCommentaryDedupeKey(payload.matchId, payload.seq);
      const inserted = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO ai_jobs (job_type, dedupe_key, payload, status, attempts, max_attempts, last_error)
        VALUES (
          'COMMENTARY',
          ${dedupeKey},
          ${JSON.stringify(payload)}::jsonb,
          'PENDING',
          0,
          ${options.maxAttempts}::smallint,
          'RECOVERED_FROM_BACKLOG'
        )
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING id
      `;
      if (inserted.length > 0) insertedCount += 1;
    }

    return {
      recovered: promotedRes.promoted + insertedCount,
      deferredBacklogCount: promotedRes.deferredBacklogCount,
    };
  });
}

export interface CommentaryEligibilitySummary {
  pending: number;
  processing: number;
  completed: number;
  retryable: number;
  failed: number;
  deferredQuota: number;
  deferredBacklog: number;
}

/**
 * Reports explicit durable delivery commentary states directly from `ai_jobs` (works across
 * restarts without relying on an in-memory `eligibleSince` timestamp).
 */
export async function getCommentaryEligibilitySummary(
  prisma: PrismaClient,
  matchId: string,
  sinceCreatedAt?: Date,
): Promise<CommentaryEligibilitySummary> {
  const rows = await prisma.$queryRaw<
    Array<{
      pending: bigint;
      processing: bigint;
      completed: bigint;
      retryable: bigint;
      failed: bigint;
      deferred_quota: bigint;
      deferred_backlog: bigint;
    }>
  >`
    SELECT
      COUNT(*) FILTER (
        WHERE j.status = 'PENDING'
          AND COALESCE(j.last_error, '') <> ${DEFERRED_BACKLOG_ERROR}
          AND (
            j.last_error IS NULL
            OR (j.last_error NOT LIKE 'BUDGET_%' AND j.last_error <> 'AI_RATE_LIMITED' AND j.attempts = 0)
          )
      )::bigint AS pending,
      COUNT(*) FILTER (WHERE j.status = 'PROCESSING')::bigint AS processing,
      COUNT(*) FILTER (WHERE j.status = 'DONE')::bigint AS completed,
      COUNT(*) FILTER (
        WHERE j.status = 'PENDING'
          AND COALESCE(j.last_error, '') <> ${DEFERRED_BACKLOG_ERROR}
          AND j.attempts > 0
          AND (j.last_error IS NULL OR (j.last_error NOT LIKE 'BUDGET_%' AND j.last_error <> 'AI_RATE_LIMITED'))
      )::bigint AS retryable,
      COUNT(*) FILTER (WHERE j.status = 'FAILED')::bigint AS failed,
      COUNT(*) FILTER (
        WHERE j.status = 'PENDING'
          AND (j.last_error LIKE 'BUDGET_%' OR j.last_error = 'AI_RATE_LIMITED')
      )::bigint AS deferred_quota,
      COUNT(*) FILTER (WHERE j.status = 'PENDING' AND j.last_error = ${DEFERRED_BACKLOG_ERROR})::bigint AS deferred_backlog
    FROM ai_jobs j
    WHERE j.job_type = 'COMMENTARY'
      AND j.payload->>'matchId' = ${matchId}
      AND (${sinceCreatedAt ?? null}::timestamptz IS NULL OR j.created_at >= ${sinceCreatedAt ?? null})
  `;
  const r = rows[0];
  return {
    pending: Number(r?.pending ?? 0n),
    processing: Number(r?.processing ?? 0n),
    completed: Number(r?.completed ?? 0n),
    retryable: Number(r?.retryable ?? 0n),
    failed: Number(r?.failed ?? 0n),
    deferredQuota: Number(r?.deferred_quota ?? 0n),
    deferredBacklog: Number(r?.deferred_backlog ?? 0n),
  };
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
