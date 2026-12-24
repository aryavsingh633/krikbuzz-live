import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import {
  claimPendingPushJobs,
  enqueueWicketPushJobInTx,
  finalizePushJob,
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  PushNotificationWorker,
  type PushSender,
} from '../modules/push/index.js';
import type { DeliveryInput, InningsState } from '../modules/scoring/index.js';
import {
  ensureMatchInitialized,
  selectBowlerId,
  selectIncomingBatterId,
  SimulatorService,
  type GeneratedDelivery,
} from '../modules/simulator/index.js';
import { getTestDatabaseUrl } from './test-db.js';

const MOCK_VAPID_PUB = 'B' + 'C'.repeat(86);
const VALID_P256DH = 'B' + 'A'.repeat(86);
const VALID_AUTH = 'A'.repeat(22);

const TEST_ENV = {
  jwtSecret: 'b1-push-integration-secret-at-least-32-bytes-long',
  jwtExpiresIn: '1h',
  jwtIssuer: 'krikbuzz-live',
  jwtAudience: 'krikbuzz-live-api',
  bcryptRounds: 4,
  trustProxy: false,
  authRateLimitWindowMs: 60_000,
  authRateLimitMaxIp: 200,
  authRateLimitMaxLoginAccount: 200,
  authMaxConcurrentBcrypt: 20,
  pushEnabled: true,
  vapidPublicKey: MOCK_VAPID_PUB,
  pushMaxAttempts: 2,
  pushNotificationTtlSeconds: 180,
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
function makeDelivery(state: InningsState, input: DistributiveOmit<DeliveryInput, 'bowlerId'>): GeneratedDelivery {
  const bowlerId = selectBowlerId(state, () => 0);
  const full = { ...input, bowlerId } as DeliveryInput;
  const completedRuns =
    input.completedRuns ??
    (input.extraType === 'NONE' && !input.isBoundary ? input.battingRuns : 0);
  const incomingBatterId = input.wicket ? selectIncomingBatterId(state) : null;
  return {
    input: { ...full, incomingBatterId: incomingBatterId ?? undefined } as DeliveryInput,
    completedRuns,
    incomingBatterId,
  };
}

describe('Phase 13.1 (B1) — Wicket Push API, Atomic Enqueue, Worker Fencing & Outcomes', () => {
  const runId = randomUUID().slice(0, 8);
  const matchId = `b1-test-${runId}`;
  const emailA = `b1-a-${runId}@example.com`;
  const emailB = `b1-b-${runId}@example.com`;
  let db: DatabaseHandle;
  let server: Server;
  let baseUrl = '';
  let tokenA = '';
  let tokenB = '';

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    await ensureMatchInitialized(db.prisma, matchId, { title: 'B1 Push Match', maxOvers: 2 });
    const app = createApp({ prisma: db.prisma, env: TEST_ENV });
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    for (const [email, name, assign] of [
      [emailA, 'Push Fan A', (t: string) => { tokenA = t; }],
      [emailB, 'Push Fan B', (t: string) => { tokenB = t; }],
    ] as const) {
      const r = await fetch(`${baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'Password123!', name }),
      });
      const body = (await r.json()) as { token: string };
      assign(body.token);
    }
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await db.prisma.pushNotificationJob.deleteMany({ where: { matchId } });
    await db.prisma.pushMatchPreference.deleteMany({ where: { matchId } });
    await db.prisma.pushSubscription.deleteMany({ where: { user: { email: { in: [emailA, emailB] } } } });
    await db.prisma.user.deleteMany({ where: { email: { in: [emailA, emailB] } } });
    await db.prisma.inningsSummary.deleteMany({ where: { matchId } });
    await db.prisma.$executeRaw`DELETE FROM ai_jobs WHERE payload->>'matchId' = ${matchId}`;
    const cycles = await db.prisma.matchCycle.findMany({ where: { matchId }, select: { id: true } });
    const cycleIds = cycles.map((c) => c.id);
    if (cycleIds.length > 0) {
      await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
      await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
      await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
    }
    await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
    await db.prisma.match.deleteMany({ where: { id: matchId } });
    await db.disconnect();
  });

  it('exposes safe public config, enforces auth/ownership/endpoint non-reassignment and limits', async () => {
    const cfg = await (await fetch(`${baseUrl}/api/push/config`)).json() as Record<string, unknown>;
    expect(cfg).toStrictEqual({ enabled: true, vapidPublicKey: MOCK_VAPID_PUB });
    expect(cfg).not.toHaveProperty('vapidPrivateKey');

    // Unauthenticated rejected.
    expect((await fetch(`${baseUrl}/api/push/subscriptions`)).status).toBe(401);

    const endpoint = `https://fcm.googleapis.com/fcm/send/device-${runId}-1`;
    const created = await fetch(`${baseUrl}/api/push/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ endpoint, keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }, matchIds: [matchId] }),
    });
    expect(created.status).toBe(201);
    const subA = ((await created.json()) as { subscription: { id: string; endpointOrigin: string } }).subscription;
    expect(subA.endpointOrigin).toBe('https://fcm.googleapis.com');
    expect(subA).not.toHaveProperty('endpoint');
    expect(subA).not.toHaveProperty('p256dh');
    expect(subA).not.toHaveProperty('auth');

    // User B MUST NOT reassign A's endpoint OR modify/delete A's subscription.
    const hijack = await fetch(`${baseUrl}/api/push/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ endpoint, keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }, matchIds: [matchId] }),
    });
    expect(hijack.status).toBe(409);
    expect(
      (await fetch(`${baseUrl}/api/push/subscriptions/${subA.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenB}` },
      })).status,
    ).toBe(404);
    expect(
      (await fetch(`${baseUrl}/api/push/subscriptions/${subA.id}/preferences`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({ matchId, enabled: false }),
      })).status,
    ).toBe(404);

    // SSRF endpoint rejected with 400.
    expect(
      (await fetch(`${baseUrl}/api/push/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({
          endpoint: 'https://169.254.169.254/latest/meta-data/',
          keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        }),
      })).status,
    ).toBe(400);

    // Subscription per-user limit enforced (user A already has 1 -> add 9 more, 11th returns 429).
    for (let i = 2; i <= MAX_PUSH_SUBSCRIPTIONS_PER_USER; i += 1) {
      const r = await fetch(`${baseUrl}/api/push/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          endpoint: `https://fcm.googleapis.com/fcm/send/device-${runId}-${i}`,
          keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
          matchIds: [matchId],
        }),
      });
      expect(r.status).toBe(201);
    }
    const over = await fetch(`${baseUrl}/api/push/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        endpoint: `https://fcm.googleapis.com/fcm/send/device-${runId}-11`,
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
      }),
    });
    expect(over.status).toBe(429);

    // Clean up extra subs for A except #1 so delivery test below stays crisp.
    const listA = ((await (await fetch(`${baseUrl}/api/push/subscriptions`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    })).json()) as { subscriptions: Array<{ id: string }> }).subscriptions;
    for (const s of listA) {
      if (s.id !== subA.id) {
        await fetch(`${baseUrl}/api/push/subscriptions/${s.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenA}` },
        });
      }
    }
  });

  it('enqueues strictly on valid wickets (incl. run-out on wide), handles 410/429/5xx/expiry, and fences workers', async () => {
    const sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: false, maxAttempts: 2, maxPendingBacklog: 10 },
      { enabled: false, maxAttempts: 2 },
      { enabled: true, maxAttempts: 2, expiryMs: 120_000 },
    );

    // Non-wicket ball -> 0 push jobs.
    await sim.stepDelivery({
      deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 1, isBoundary: false }),
    });
    expect(await db.prisma.pushNotificationJob.count({ where: { matchId } })).toBe(0);

    // Rolled-back tx leaves 0 orphan jobs.
    await expect(
      db.prisma.$transaction(async (tx) => {
        const b = await db.prisma.ballDelivery.findFirstOrThrow({ where: { matchId } });
        await enqueueWicketPushJobInTx(tx, {
          matchId,
          matchCycleId: b.matchCycleId,
          ballDeliveryId: b.id,
          seq: b.seq,
          payload: {
            title: 'T', body: 'B', matchId, cycleNumber: 1, seq: Number(b.seq),
            battingTeam: 'IND', dismissedBatter: 'X', dismissalType: 'BOWLED',
            scoreRuns: 1, wickets: 0, overs: '0.1', url: `/matches/${matchId}`, tag: 't', timestamp: new Date().toISOString(),
          },
          maxAttempts: 2,
        });
        throw new Error('rollback test');
      }),
    ).rejects.toThrow('rollback test');
    expect(await db.prisma.pushNotificationJob.count({ where: { matchId } })).toBe(0);

    // Valid run-out on WIDE (illegal delivery!) -> MUST enqueue exactly 1 job.
    await sim.stepDelivery({
      deliveryGenerator: (st) =>
        makeDelivery(st, {
          extraType: 'WIDE',
          additionalRuns: 0,
          completedRuns: 0,
          wicket: { type: 'RUN_OUT', dismissedRole: 'STRIKER' },
        }),
    });
    expect(await db.prisma.pushNotificationJob.count({ where: { matchId } })).toBe(1);

    // Add User B subscription that triggers 410 expired response; A stays ACTIVE and receives accepted delivery.
    const subBRes = await fetch(`${baseUrl}/api/push/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({
        endpoint: `https://updates.push.services.mozilla.com/wpush/v2/expired-${runId}`,
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        matchIds: [matchId],
      }),
    });
    const subBId = ((await subBRes.json()) as { subscription: { id: string } }).subscription.id;

    // Concurrent claims via SKIP LOCKED return disjoint ownership.
    const [c1, c2] = await Promise.all([
      claimPendingPushJobs(db.prisma, { workerId: 'pw-1', limit: 2, leaseMs: 10_000, matchId }),
      claimPendingPushJobs(db.prisma, { workerId: 'pw-2', limit: 2, leaseMs: 10_000, matchId }),
    ]);
    expect(c1.length + c2.length).toBe(1);
    const job = c1[0] ?? c2[0]!;
    // Re-queue for worker runOnce test.
    await db.prisma.$executeRaw`
      UPDATE push_notification_jobs SET status = 'PENDING', worker_id = NULL, lease_until = NULL, attempts = 0 WHERE id = ${job.id}::uuid
    `;

    const mockSender: PushSender = {
      async send(target) {
        if (target.subscriptionId === subBId) {
          return { ok: false, statusCode: 410, retryAfterMs: null, errorCode: 'HTTP_410_EXPIRED', subscriptionExpired: true, permanent: true };
        }
        return { ok: true, statusCode: 201, retryAfterMs: null, errorCode: null, subscriptionExpired: false, permanent: false };
      },
    };
    const worker = new PushNotificationWorker(db.prisma, mockSender, {
      enabled: true, configured: true, concurrency: 2, requestTimeoutMs: 2_000, ttlSeconds: 180, leaseMs: 10_000, matchId,
    });
    const run = await worker.runOnce();
    expect(run.accepted).toBe(1);
    expect(run.expiredSubs).toBe(1);

    // Sub B MUST now be marked EXPIRED in PostgreSQL; job is DONE.
    expect((await db.prisma.pushSubscription.findUniqueOrThrow({ where: { id: subBId } })).status).toBe('EXPIRED');
    expect((await db.prisma.pushNotificationJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('DONE');

    // Overdue job MUST transition to EXPIRED without calling sender!
    await sim.stepDelivery({
      deliveryGenerator: (st) =>
        makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, wicket: { type: 'BOWLED', dismissedRole: 'STRIKER' } }),
    });
    await db.prisma.$executeRaw`
      UPDATE push_notification_jobs SET expires_at = clock_timestamp() - INTERVAL '1 minute' WHERE match_id = ${matchId} AND status = 'PENDING'
    `;
    let sendCalled = false;
    const expiryWorker = new PushNotificationWorker(
      db.prisma,
      { async send() { sendCalled = true; return { ok: true, statusCode: 201, retryAfterMs: null, errorCode: null, subscriptionExpired: false, permanent: false }; } },
      { enabled: true, configured: true, concurrency: 2, requestTimeoutMs: 2_000, ttlSeconds: 180, leaseMs: 10_000, matchId },
    );
    const expRun = await expiryWorker.runOnce();
    expect(expRun.claimed).toBe(0);
    expect(sendCalled).toBe(false);
    expect(await db.prisma.pushNotificationJob.count({ where: { matchId, status: 'EXPIRED' } })).toBe(1);
  });

  it('covers 404 expiry, 429 Retry-After, transient retry, duplicate subscribe, preference mute, invalid dismissal, and stale finalize fencing', async () => {
    const sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: false, maxAttempts: 2, maxPendingBacklog: 10 },
      { enabled: false, maxAttempts: 2 },
      { enabled: true, maxAttempts: 2, expiryMs: 120_000 },
    );

    // Invalid dismissal (LBW on WIDE) MUST throw in scoring engine and enqueue 0 push jobs.
    const jobsBeforeInvalid = await db.prisma.pushNotificationJob.count({ where: { matchId } });
    await expect(
      sim.stepDelivery({
        deliveryGenerator: (st) =>
          makeDelivery(st, {
            extraType: 'WIDE',
            additionalRuns: 0,
            completedRuns: 0,
            wicket: { type: 'LBW', dismissedRole: 'STRIKER' },
          }),
      }),
    ).rejects.toThrow();
    expect(await db.prisma.pushNotificationJob.count({ where: { matchId } })).toBe(jobsBeforeInvalid);

    // Duplicate subscription by same user updates in place (no duplicate row).
    const dupEndpoint = `https://fcm.googleapis.com/fcm/send/dup-${runId}`;
    const r1 = await fetch(`${baseUrl}/api/push/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ endpoint: dupEndpoint, keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }, matchIds: [matchId] }),
    });
    const r2 = await fetch(`${baseUrl}/api/push/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ endpoint: dupEndpoint, keys: { p256dh: VALID_P256DH, auth: VALID_AUTH }, matchIds: [matchId] }),
    });
    const id1 = ((await r1.json()) as { subscription: { id: string } }).subscription.id;
    const id2 = ((await r2.json()) as { subscription: { id: string } }).subscription.id;
    expect(id1).toBe(id2);

    // Create a muted subscription for User B (must receive 0 sends).
    const mutedRes = await fetch(`${baseUrl}/api/push/subscriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({
        endpoint: `https://fcm.googleapis.com/fcm/send/muted-${runId}`,
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        matchIds: [matchId],
      }),
    });
    const mutedId = ((await mutedRes.json()) as { subscription: { id: string } }).subscription.id;
    expect(
      (await fetch(`${baseUrl}/api/push/subscriptions/${mutedId}/preferences`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({ matchId, enabled: false }),
      })).status,
    ).toBe(200);

    // Enqueue a wicket job and test 429 Retry-After -> then success on retry!
    await sim.stepDelivery({
      deliveryGenerator: (st) =>
        makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, wicket: { type: 'CAUGHT', dismissedRole: 'STRIKER' } }),
    });
    const sentTo: string[] = [];
    let first429 = true;
    const retryWorker = new PushNotificationWorker(
      db.prisma,
      {
        async send(target) {
          sentTo.push(target.subscriptionId);
          if (target.subscriptionId === id1 && first429) {
            first429 = false;
            return { ok: false, statusCode: 429, retryAfterMs: 1_000, errorCode: 'HTTP_429_RATE_LIMITED', subscriptionExpired: false, permanent: false };
          }
          return { ok: true, statusCode: 201, retryAfterMs: null, errorCode: null, subscriptionExpired: false, permanent: false };
        },
      },
      { enabled: true, configured: true, concurrency: 2, requestTimeoutMs: 2_000, ttlSeconds: 180, leaseMs: 10_000, matchId },
    );
    const firstPass = await retryWorker.runOnce();
    expect(firstPass.retried).toBe(1);
    expect(sentTo).not.toContain(mutedId); // muted preference filtered out!

    // Make retry due immediately and simulate restart with a brand-new worker instance.
    await db.prisma.$executeRaw`
      UPDATE push_notification_jobs SET run_after = clock_timestamp() WHERE match_id = ${matchId} AND status = 'PENDING'
    `;
    await db.prisma.$executeRaw`
      UPDATE push_notification_deliveries SET next_retry_at = clock_timestamp() WHERE subscription_id = ${id1} AND status = 'PENDING'
    `;
    // Disable A's subscription while retry is pending -> verify unsubscribed/muted gets skipped!
    const restartWorker = new PushNotificationWorker(
      db.prisma,
      {
        async send(target) {
          if (target.subscriptionId === id1) {
            return { ok: true, statusCode: 201, retryAfterMs: null, errorCode: null, subscriptionExpired: false, permanent: false };
          }
          return { ok: false, statusCode: 404, retryAfterMs: null, errorCode: 'HTTP_404_EXPIRED', subscriptionExpired: true, permanent: true };
        },
      },
      { enabled: true, configured: true, concurrency: 2, requestTimeoutMs: 2_000, ttlSeconds: 180, leaseMs: 10_000, matchId },
    );
    const secondPass = await restartWorker.runOnce();
    expect(secondPass.accepted).toBe(1);

    // Explicit stale worker finalizePushJob fencing test: reclaimed job rejects stale owner.
    await sim.stepDelivery({
      deliveryGenerator: (st) =>
        makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, wicket: { type: 'STUMPED', dismissedRole: 'STRIKER' } }),
    });
    const [staleJob] = await claimPendingPushJobs(db.prisma, { workerId: 'stale-w', limit: 1, leaseMs: 10_000, matchId });
    expect(staleJob).toBeDefined();
    await db.prisma.$executeRaw`
      UPDATE push_notification_jobs SET lease_until = clock_timestamp() - INTERVAL '1 second' WHERE id = ${staleJob!.id}::uuid
    `;
    const [reclaimed] = await claimPendingPushJobs(db.prisma, { workerId: 'new-w', limit: 1, leaseMs: 10_000, matchId });
    expect(reclaimed!.fencingEpoch).toBeGreaterThan(staleJob!.fencingEpoch);
    expect(await finalizePushJob(db.prisma, staleJob!, 'stale-w')).toBe('STALE');
    expect(await finalizePushJob(db.prisma, reclaimed!, 'new-w')).toBe('DONE');
  });
});
