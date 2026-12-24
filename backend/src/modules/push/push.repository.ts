import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import { extractEndpointOrigin } from './push.validation.js';
import {
  buildWicketPushDedupeKey,
  DEFAULT_PUSH_JOB_EXPIRY_MS,
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  type ClaimedPushJob,
  type PushSendResult,
  type PushSendTarget,
  type PushSubscriptionInput,
  type SafePushSubscriptionDto,
  type WicketPushPayload,
} from './push.types.js';

interface RawPushJobRow {
  id: string;
  match_id: string;
  match_cycle_id: string;
  ball_delivery_id: string;
  seq: bigint;
  payload: unknown;
  attempts: number;
  max_attempts: number;
  worker_id: string;
  fencing_epoch: bigint;
  expires_at: Date;
}

interface PendingTargetRow {
  delivery_id: string;
  subscription_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  attempts: number;
}

/**
 * Registers or refreshes a browser push subscription for the authenticated user.
 * - Strictly refuses silently reassigning an endpoint owned by another account (409).
 * - Enforces MAX_PUSH_SUBSCRIPTIONS_PER_USER per account.
 * - Persists match preferences (defaults to ["demo"] when omitted).
 */
export async function upsertUserPushSubscription(
  prisma: PrismaClient,
  userId: string,
  input: PushSubscriptionInput,
): Promise<SafePushSubscriptionDto> {
  const defaultMatchIds = input.matchIds && input.matchIds.length > 0 ? input.matchIds : ['demo'];

  return prisma.$transaction(async (tx) => {
    const existing = await tx.pushSubscription.findUnique({
      where: { endpoint: input.endpoint },
      select: { id: true, userId: true },
    });

    if (existing && existing.userId !== userId) {
      throw new AppError(
        409,
        'This browser push subscription is already registered to another account. Unsubscribe on the previous account first.',
        'ENDPOINT_ALREADY_OWNED',
      );
    }

    let subId: string;
    if (existing) {
      const updated = await tx.pushSubscription.update({
        where: { id: existing.id },
        data: {
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          userAgent: input.userAgent ?? undefined,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      subId = updated.id;
    } else {
      const activeCount = await tx.pushSubscription.count({
        where: { userId, status: { in: ['ACTIVE', 'DISABLED'] } },
      });
      if (activeCount >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
        throw new AppError(
          429,
          `Maximum of ${MAX_PUSH_SUBSCRIPTIONS_PER_USER} push subscriptions per user reached`,
          'PUSH_SUBSCRIPTION_LIMIT_REACHED',
        );
      }
      const created = await tx.pushSubscription.create({
        data: {
          userId,
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          userAgent: input.userAgent ?? null,
          status: 'ACTIVE',
        },
        select: { id: true },
      });
      subId = created.id;
    }

    // Ensure preferences reference existing matches only.
    const validMatches = await tx.match.findMany({
      where: { id: { in: [...defaultMatchIds] } },
      select: { id: true },
    });
    for (const m of validMatches) {
      await tx.pushMatchPreference.upsert({
        where: { subscriptionId_matchId: { subscriptionId: subId, matchId: m.id } },
        create: { subscriptionId: subId, matchId: m.id, enabled: true },
        update: { enabled: true },
      });
    }

    const full = await tx.pushSubscription.findUniqueOrThrow({
      where: { id: subId },
      include: { preferences: { orderBy: { matchId: 'asc' } } },
    });
    return toSafeSubscriptionDto(full);
  });
}

function toSafeSubscriptionDto(sub: {
  id: string;
  endpoint: string;
  userAgent: string | null;
  status: 'ACTIVE' | 'DISABLED' | 'EXPIRED';
  lastSuccessAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  preferences: Array<{ matchId: string; enabled: boolean }>;
}): SafePushSubscriptionDto {
  return {
    id: sub.id,
    endpointOrigin: extractEndpointOrigin(sub.endpoint),
    deviceLabel: sub.userAgent,
    status: sub.status,
    preferences: sub.preferences.map((p) => ({ matchId: p.matchId, enabled: p.enabled })),
    lastSuccessAt: sub.lastSuccessAt?.toISOString() ?? null,
    createdAt: sub.createdAt.toISOString(),
    updatedAt: sub.updatedAt.toISOString(),
  };
}

export async function listUserPushSubscriptions(
  prisma: PrismaClient,
  userId: string,
): Promise<SafePushSubscriptionDto[]> {
  const subs = await prisma.pushSubscription.findMany({
    where: { userId },
    include: { preferences: { orderBy: { matchId: 'asc' } } },
    orderBy: { createdAt: 'desc' },
    take: MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  });
  return subs.map(toSafeSubscriptionDto);
}

export async function deleteUserPushSubscription(
  prisma: PrismaClient,
  userId: string,
  subscriptionId: string,
): Promise<boolean> {
  const deleted = await prisma.pushSubscription.deleteMany({
    where: { id: subscriptionId, userId },
  });
  return deleted.count > 0;
}

export async function updateUserPushPreference(
  prisma: PrismaClient,
  userId: string,
  subscriptionId: string,
  matchId: string,
  enabled: boolean,
): Promise<SafePushSubscriptionDto | null> {
  return prisma.$transaction(async (tx) => {
    const owned = await tx.pushSubscription.findFirst({
      where: { id: subscriptionId, userId },
      select: { id: true },
    });
    if (!owned) return null;

    const match = await tx.match.findUnique({ where: { id: matchId }, select: { id: true } });
    if (!match) {
      throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
    }

    await tx.pushMatchPreference.upsert({
      where: { subscriptionId_matchId: { subscriptionId, matchId } },
      create: { subscriptionId, matchId, enabled },
      update: { enabled },
    });

    const full = await tx.pushSubscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      include: { preferences: { orderBy: { matchId: 'asc' } } },
    });
    return toSafeSubscriptionDto(full);
  });
}

/**
 * Enqueues exactly one durable wicket push job INSIDE the committing wicket delivery tx.
 * - Deterministic `dedupe_key = "wicket-push:<ballDeliveryId>"` guarantees idempotency.
 * - Rolls back atomically on failed transactions (zero orphan jobs).
 * - Never sends network calls or AI requests inside the DB transaction.
 */
export async function enqueueWicketPushJobInTx(
  tx: Prisma.TransactionClient,
  params: {
    matchId: string;
    matchCycleId: string;
    ballDeliveryId: string;
    seq: bigint;
    payload: WicketPushPayload;
    maxAttempts: number;
    expiryMs?: number;
  },
): Promise<boolean> {
  const dedupeKey = buildWicketPushDedupeKey(params.ballDeliveryId);
  const safeMaxAttempts = Math.max(1, Math.min(10, params.maxAttempts));
  const safeExpiryMs = Math.max(30_000, Math.min(30 * 60_000, params.expiryMs ?? DEFAULT_PUSH_JOB_EXPIRY_MS));

  const inserted = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO push_notification_jobs (
      match_id, match_cycle_id, ball_delivery_id, seq, dedupe_key,
      payload, status, max_attempts, run_after, expires_at
    )
    VALUES (
      ${params.matchId},
      ${params.matchCycleId}::uuid,
      ${params.ballDeliveryId}::uuid,
      ${params.seq},
      ${dedupeKey},
      ${JSON.stringify(params.payload)}::jsonb,
      'PENDING'::"PushJobStatus",
      ${safeMaxAttempts}::smallint,
      clock_timestamp(),
      clock_timestamp() + (${safeExpiryMs} * INTERVAL '1 millisecond')
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id
  `;
  return inserted.length > 0;
}

/**
 * Marks overdue wicket jobs EXPIRED (prevents stale alerts hours later), then claims eligible
 * PENDING or lease-expired PROCESSING jobs with `FOR UPDATE SKIP LOCKED` + `fencing_epoch`.
 */
export async function claimPendingPushJobs(
  prisma: PrismaClient,
  options: { workerId: string; limit: number; leaseMs: number; matchId?: string },
): Promise<ClaimedPushJob[]> {
  const safeLimit = Math.max(1, Math.min(10, options.limit));
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      UPDATE push_notification_jobs
      SET status = 'EXPIRED', lease_until = NULL, last_error = 'JOB_EXPIRED', completed_at = clock_timestamp()
      WHERE status IN ('PENDING', 'PROCESSING')
        AND expires_at <= clock_timestamp()
    `;

    const rows = options.matchId
      ? await tx.$queryRaw<RawPushJobRow[]>`
          WITH candidate_ids AS (
            SELECT id
            FROM push_notification_jobs
            WHERE match_id = ${options.matchId}
              AND expires_at > clock_timestamp()
              AND (
                (status = 'PENDING' AND run_after <= clock_timestamp())
                OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
              )
            ORDER BY seq ASC
            LIMIT ${safeLimit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE push_notification_jobs j
          SET
            status = 'PROCESSING',
            worker_id = ${options.workerId},
            fencing_epoch = j.fencing_epoch + 1,
            lease_until = clock_timestamp() + (${options.leaseMs} * INTERVAL '1 millisecond'),
            attempts = j.attempts + 1
          FROM candidate_ids c
          WHERE j.id = c.id
          RETURNING j.id, j.match_id, j.match_cycle_id, j.ball_delivery_id, j.seq, j.payload,
                    j.attempts, j.max_attempts, j.worker_id, j.fencing_epoch, j.expires_at
        `
      : await tx.$queryRaw<RawPushJobRow[]>`
          WITH candidate_ids AS (
            SELECT id
            FROM push_notification_jobs
            WHERE expires_at > clock_timestamp()
              AND (
                (status = 'PENDING' AND run_after <= clock_timestamp())
                OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
              )
            ORDER BY seq ASC
            LIMIT ${safeLimit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE push_notification_jobs j
          SET
            status = 'PROCESSING',
            worker_id = ${options.workerId},
            fencing_epoch = j.fencing_epoch + 1,
            lease_until = clock_timestamp() + (${options.leaseMs} * INTERVAL '1 millisecond'),
            attempts = j.attempts + 1
          FROM candidate_ids c
          WHERE j.id = c.id
          RETURNING j.id, j.match_id, j.match_cycle_id, j.ball_delivery_id, j.seq, j.payload,
                    j.attempts, j.max_attempts, j.worker_id, j.fencing_epoch, j.expires_at
        `;

    return rows.map((r) => ({
      id: r.id,
      matchId: r.match_id,
      matchCycleId: r.match_cycle_id,
      ballDeliveryId: r.ball_delivery_id,
      seq: r.seq,
      payload: r.payload as WicketPushPayload,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      workerId: r.worker_id,
      fencingEpoch: r.fencing_epoch,
      expiresAt: r.expires_at,
    }));
  });
}

/**
 * Ensures idempotent delivery rows exist for currently eligible ACTIVE subscriptions following
 * `job.matchId` (created before job creation time so new signups aren't flooded retroactively),
 * and returns a bounded batch of due PENDING targets re-checked against live eligibility.
 */
export async function prepareAndFetchPushTargets(
  prisma: PrismaClient,
  job: ClaimedPushJob,
  batchLimit = 100,
): Promise<Array<PushSendTarget & { deliveryId: string; attempts: number }>> {
  const safeLimit = Math.max(1, Math.min(200, batchLimit));
  await prisma.$executeRaw`
    INSERT INTO push_notification_deliveries (job_id, subscription_id, status)
    SELECT ${job.id}::uuid, s.id, 'PENDING'::"PushDeliveryStatus"
    FROM push_subscriptions s
    JOIN push_match_preferences p ON p.subscription_id = s.id
    WHERE p.match_id = ${job.matchId}
      AND p.enabled = true
      AND s.status = 'ACTIVE'
    ON CONFLICT (job_id, subscription_id) DO NOTHING
  `;

  // Recheck live subscription status & preference immediately before outbound send so
  // unsubscribed/disabled devices are never notified.
  const rows = await prisma.$queryRaw<PendingTargetRow[]>`
    SELECT
      d.id AS delivery_id,
      s.id AS subscription_id,
      s.endpoint,
      s.p256dh,
      s.auth,
      d.attempts
    FROM push_notification_deliveries d
    JOIN push_subscriptions s ON s.id = d.subscription_id
    JOIN push_match_preferences p
      ON p.subscription_id = s.id AND p.match_id = ${job.matchId}
    WHERE d.job_id = ${job.id}::uuid
      AND d.status = 'PENDING'
      AND s.status = 'ACTIVE'
      AND p.enabled = true
      AND (d.next_retry_at IS NULL OR d.next_retry_at <= clock_timestamp())
    ORDER BY d.id ASC
    LIMIT ${safeLimit}
  `;

  return rows.map((r) => ({
    deliveryId: r.delivery_id,
    subscriptionId: r.subscription_id,
    endpoint: r.endpoint,
    p256dh: r.p256dh,
    auth: r.auth,
    attempts: r.attempts,
  }));
}

/** Records one delivery attempt outcome idempotently and deactivates expired (404/410) subs. */
export async function recordPushDeliveryOutcome(
  prisma: PrismaClient,
  params: {
    deliveryId: string;
    subscriptionId: string;
    attemptsAfter: number;
    maxAttempts: number;
    result: PushSendResult;
    retryBackoffMs: number;
  },
): Promise<'ACCEPTED' | 'EXPIRED_SUB' | 'RETRY' | 'FAILED'> {
  const { deliveryId, subscriptionId, attemptsAfter, maxAttempts, result, retryBackoffMs } = params;
  return prisma.$transaction(async (tx) => {
    if (result.ok) {
      const updated = await tx.$executeRaw`
        UPDATE push_notification_deliveries
        SET status = 'ACCEPTED',
            attempts = ${attemptsAfter}::smallint,
            status_code = ${result.statusCode}::smallint,
            next_retry_at = NULL,
            last_error = NULL,
            attempted_at = clock_timestamp(),
            accepted_at = clock_timestamp()
        WHERE id = ${deliveryId}::uuid AND status = 'PENDING'
      `;
      if (Number(updated) > 0) {
        await tx.$executeRaw`
          UPDATE push_subscriptions SET last_success_at = clock_timestamp() WHERE id = ${subscriptionId}::uuid
        `;
      }
      return 'ACCEPTED';
    }

    if (result.subscriptionExpired) {
      await tx.$executeRaw`
        UPDATE push_notification_deliveries
        SET status = 'EXPIRED_SUB',
            attempts = ${attemptsAfter}::smallint,
            status_code = ${result.statusCode}::smallint,
            next_retry_at = NULL,
            last_error = ${result.errorCode?.slice(0, 200) ?? 'EXPIRED'},
            attempted_at = clock_timestamp()
        WHERE id = ${deliveryId}::uuid AND status = 'PENDING'
      `;
      await tx.$executeRaw`
        UPDATE push_subscriptions SET status = 'EXPIRED' WHERE id = ${subscriptionId}::uuid AND status = 'ACTIVE'
      `;
      return 'EXPIRED_SUB';
    }

    const shouldFail = result.permanent || attemptsAfter >= maxAttempts;
    if (shouldFail) {
      await tx.$executeRaw`
        UPDATE push_notification_deliveries
        SET status = 'FAILED',
            attempts = ${attemptsAfter}::smallint,
            status_code = ${result.statusCode}::smallint,
            next_retry_at = NULL,
            last_error = ${result.errorCode?.slice(0, 200) ?? 'FAILED'},
            attempted_at = clock_timestamp()
        WHERE id = ${deliveryId}::uuid AND status = 'PENDING'
      `;
      return 'FAILED';
    }

    const delayMs = Math.max(1_000, Math.min(120_000, Math.round(result.retryAfterMs ?? retryBackoffMs)));
    await tx.$executeRaw`
      UPDATE push_notification_deliveries
      SET attempts = ${attemptsAfter}::smallint,
          status_code = ${result.statusCode}::smallint,
          next_retry_at = clock_timestamp() + (${delayMs} * INTERVAL '1 millisecond'),
          last_error = ${result.errorCode?.slice(0, 200) ?? 'RETRY'},
          attempted_at = clock_timestamp()
      WHERE id = ${deliveryId}::uuid AND status = 'PENDING'
    `;
    return 'RETRY';
  });
}

/**
 * Verifies fencing ownership (`worker_id` + `fencing_epoch` + active lease) before finalizing
 * or rescheduling a push notification job. Returns false if a newer worker reclaimed it.
 */
export async function finalizePushJob(
  prisma: PrismaClient,
  job: ClaimedPushJob,
  workerId: string,
): Promise<'DONE' | 'PENDING' | 'FAILED' | 'EXPIRED' | 'STALE'> {
  return prisma.$transaction(async (tx) => {
    // Check live remaining eligible PENDING deliveries (ignoring disabled/expired subscriptions).
    const pendingRows = await tx.$queryRaw<
      Array<{ cnt: bigint; min_retry_ms: number | null; failed_cnt: bigint }>
    >`
      SELECT
        COUNT(*) FILTER (
          WHERE d.status = 'PENDING' AND s.status = 'ACTIVE' AND p.enabled = true
        ) AS cnt,
        MIN(GREATEST(500, EXTRACT(EPOCH FROM (d.next_retry_at - clock_timestamp())) * 1000))
          FILTER (WHERE d.status = 'PENDING' AND s.status = 'ACTIVE' AND p.enabled = true AND d.next_retry_at IS NOT NULL)::float8 AS min_retry_ms,
        COUNT(*) FILTER (WHERE d.status = 'FAILED') AS failed_cnt
      FROM push_notification_deliveries d
      JOIN push_subscriptions s ON s.id = d.subscription_id
      JOIN push_match_preferences p ON p.subscription_id = s.id AND p.match_id = ${job.matchId}
      WHERE d.job_id = ${job.id}::uuid
    `;
    const pendingCount = Number(pendingRows[0]?.cnt ?? 0n);
    const nextDelayMs = Math.max(1_000, Math.min(120_000, Math.ceil(pendingRows[0]?.min_retry_ms ?? 5_000)));

    let nextStatus: 'DONE' | 'PENDING' | 'FAILED' | 'EXPIRED';
    if (pendingCount === 0) {
      // All eligible targets reached terminal states (individual failures live on delivery rows).
      nextStatus = 'DONE';
    } else if (job.expiresAt.getTime() <= Date.now()) {
      nextStatus = 'EXPIRED';
    } else if (job.attempts >= job.maxAttempts) {
      nextStatus = 'FAILED';
    } else {
      nextStatus = 'PENDING';
    }

    const updated =
      nextStatus === 'PENDING'
        ? await tx.$executeRaw`
            UPDATE push_notification_jobs
            SET status = 'PENDING',
                worker_id = NULL,
                lease_until = NULL,
                run_after = clock_timestamp() + (${nextDelayMs} * INTERVAL '1 millisecond')
            WHERE id = ${job.id}::uuid
              AND status = 'PROCESSING'
              AND worker_id = ${workerId}
              AND fencing_epoch = ${job.fencingEpoch}
              AND lease_until > clock_timestamp()
          `
        : await tx.$executeRaw`
            UPDATE push_notification_jobs
            SET status = ${nextStatus}::"PushJobStatus",
                lease_until = NULL,
                completed_at = clock_timestamp()
            WHERE id = ${job.id}::uuid
              AND status = 'PROCESSING'
              AND worker_id = ${workerId}
              AND fencing_epoch = ${job.fencingEpoch}
              AND lease_until > clock_timestamp()
          `;

    return Number(updated) > 0 ? nextStatus : 'STALE';
  });
}
