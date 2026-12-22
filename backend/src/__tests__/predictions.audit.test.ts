import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type WebSocket from 'ws';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { createAuthRateLimiter, type AuthRateLimiter } from '../middleware/auth-rate-limit.js';
import type { DeliveryInput, InningsState } from '../modules/scoring/index.js';
import {
  ensureMatchInitialized,
  OverResultConflictError,
  selectBowlerId,
  selectIncomingBatterId,
  SimulatorService,
  type GeneratedDelivery,
} from '../modules/simulator/index.js';
import {
  createPrismaWsDataAccess,
  WebSocketHub,
} from '../modules/websocket/index.js';
import { getTestDatabaseUrl } from './test-db.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type TestDeliveryInput = DistributiveOmit<DeliveryInput, 'bowlerId'> & { bowlerId?: string };

function makeDelivery(state: InningsState, input: TestDeliveryInput): GeneratedDelivery {
  const bowlerId = input.bowlerId ?? selectBowlerId(state, () => 0);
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

function makeCaptureSocket() {
  const sent: string[] = [];
  return {
    readyState: 1,
    bufferedAmount: 0,
    on() {},
    send(payload: string, cb?: (err?: Error) => void) {
      sent.push(payload);
      cb?.();
    },
    ping() {},
    close() {},
    terminate() {},
    sent,
  };
}

const TEST_ENV = {
  jwtSecret: 'predictions-audit-test-secret-with-more-than-32-bytes',
  jwtExpiresIn: '24h',
  jwtIssuer: 'krikbuzz-live',
  jwtAudience: 'krikbuzz-live-api',
  bcryptRounds: 4,
  trustProxy: false,
  authRateLimitWindowMs: 60_000,
  authRateLimitMaxIp: 500,
  authRateLimitMaxLoginAccount: 200,
  authMaxConcurrentBcrypt: 50,
};

describe('Phase 6 final reliability audit tests (krikbuzz_test)', () => {
  const runId = randomUUID().slice(0, 8);
  const createdMatchIds: string[] = [];
  const createdEmails: string[] = [];
  let db: DatabaseHandle;
  let rateLimiter: AuthRateLimiter;
  let server: Server;
  let baseUrl: string;

  const newMatchId = (label: string) => {
    const id = `p6a-${label}-${runId}`;
    createdMatchIds.push(id);
    return id;
  };

  async function signupFan(label: string, displayName?: string) {
    const email = `p6a-${label}-${runId}@example.com`;
    createdEmails.push(email);
    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'FanPassword123',
        name: displayName ?? `Fan ${label}`,
      }),
    });
    const body = (await res.json()) as { token: string; user: { id: string; name: string } };
    expect(res.status).toBe(201);
    return { token: body.token, userId: body.user.id, name: body.user.name };
  }

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    rateLimiter = createAuthRateLimiter({
      windowMs: TEST_ENV.authRateLimitWindowMs,
      maxIpRequests: TEST_ENV.authRateLimitMaxIp,
      maxLoginAccountRequests: TEST_ENV.authRateLimitMaxLoginAccount,
      maxConcurrentAuthOps: TEST_ENV.authMaxConcurrentBcrypt,
    });
    server = createServer(createApp({ prisma: db.prisma, env: TEST_ENV, rateLimiter }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    rateLimiter?.close();
    if (server) {
      await new Promise<void>((r) => server.close(() => r()));
    }
    if (createdMatchIds.length > 0) {
      await db.prisma.prediction.deleteMany({ where: { matchId: { in: createdMatchIds } } });
      await db.prisma.ballDelivery.deleteMany({ where: { matchId: { in: createdMatchIds } } });
      const cycles = await db.prisma.matchCycle.findMany({
        where: { matchId: { in: createdMatchIds } },
        select: { id: true },
      });
      const cycleIds = cycles.map((c) => c.id);
      if (cycleIds.length > 0) {
        await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
        await db.prisma.match.updateMany({
          where: { id: { in: createdMatchIds } },
          data: { currentCycleId: null },
        });
        await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
        await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
      }
      await db.prisma.simulatorLease.deleteMany({ where: { matchId: { in: createdMatchIds } } });
      await db.prisma.match.deleteMany({ where: { id: { in: createdMatchIds } } });
    }
    if (createdEmails.length > 0) {
      await db.prisma.user.deleteMany({ where: { email: { in: createdEmails } } });
    }
    await db.disconnect();
  });

  it('voids unplayed-over predictions on early chase (no fabricated OverResult) & preserves valid Innings 2 picks when Innings 1 ends early', async () => {
    // Part A: Chase finishes in Innings 2 Over 1 via WIDE after fan predicted Over 2!
    const matchChase = newMatchId('unplayed-chase');
    await ensureMatchInitialized(db.prisma, matchChase, { title: 'Unplayed Chase', maxOvers: 2 });
    const simChase = new SimulatorService(db.prisma, matchChase);
    const fan = await signupFan('unplayed1');

    // Innings 1: 12 deliveries -> total 6 runs (target 7)
    for (let i = 0; i < 6; i++) {
      await simChase.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 1, isBoundary: false, completedRuns: 1 }) });
    }
    for (let i = 0; i < 6; i++) {
      await simChase.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }) });
    }

    // Innings 2 Over 1 starts with a 6 (score 6/0, target 7)
    await simChase.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 6, isBoundary: true, completedRuns: 0 }) });

    // Under ADR-20, Innings 2 Over 2 is OPEN while Over 1 is live! Fan predicts Over 2.
    const submitOver2 = await fetch(`${baseUrl}/api/matches/${matchChase}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ innings: 2, over: 2, bucket: '6-10' }),
    });
    expect(submitOver2.status).toBe(201);

    // Winning WIDE ends Innings 2 & Cycle 1 during Over 1! Over 2 NEVER occurs!
    await simChase.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'WIDE', additionalRuns: 0, isBoundary: false, completedRuns: 0 }) });

    const cycle1 = await db.prisma.matchCycle.findFirstOrThrow({ where: { matchId: matchChase, cycleNumber: 1 } });
    const over2Pred = await db.prisma.prediction.findFirstOrThrow({
      where: { matchCycleId: cycle1.id, inningsNumber: 2, overNumber: 2 },
    });
    expect(over2Pred.status).toBe('VOIDED');
    expect(over2Pred.pointsAwarded).toBe(0);
    // ZERO PENDING predictions remain in completed Cycle 1!
    expect(await db.prisma.prediction.count({ where: { matchCycleId: cycle1.id, status: 'PENDING' } })).toBe(0);
    // NO fabricated OverResult row exists for unplayed Over 2!
    expect(await db.prisma.overResult.count({ where: { matchCycleId: cycle1.id, inningsNumber: 2, overNumber: 2 } })).toBe(0);
    // Excluded from settled leaderboard counts
    const lb = (await (await fetch(`${baseUrl}/api/matches/${matchChase}/leaderboard?scope=all`)).json()) as { leaderboard: unknown[] };
    expect(lb.leaderboard).toStrictEqual([]);

    // Part B: Innings 1 bowls out early in Over 2 -> Innings 1 Over 3 VOIDED, Innings 2 Over 1 stays PENDING!
    const matchAllOut = newMatchId('allout-inn1');
    await ensureMatchInitialized(db.prisma, matchAllOut, { title: 'AllOut Inn1', maxOvers: 3 });
    const simAo = new SimulatorService(db.prisma, matchAllOut);
    const fanAo = await signupFan('allout1');
    const c1Ao = await db.prisma.matchCycle.findFirstOrThrow({ where: { matchId: matchAllOut, cycleNumber: 1 } });

    // Take 9 wickets in Over 1 (6 legal + 3 illegal) then start Over 2
    for (let i = 0; i < 6; i++) {
      await simAo.stepDelivery({
        deliveryGenerator: (st) =>
          makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0, wicket: { type: 'BOWLED', dismissedRole: 'STRIKER' } }),
      });
    }
    // Start Over 2 with a dot ball (unlocks Innings 1 Over 3)
    await simAo.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }) });

    expect(
      (
        await fetch(`${baseUrl}/api/matches/${matchAllOut}/predictions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fanAo.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ innings: 1, over: 3, bucket: '6-10' }),
        })
      ).status,
    ).toBe(201);

    // Seed a valid upcoming Innings 2 Over 1 pending prediction
    await db.prisma.prediction.create({
      data: {
        matchId: matchAllOut,
        matchCycleId: c1Ao.id,
        userId: fanAo.userId,
        inningsNumber: 2,
        overNumber: 1,
        bucket: 'BUCKET_6_10',
        status: 'PENDING',
      },
    });

    // Deliver 4 wickets -> 10th wicket falls on Over 2 ball 5 (innings 1 ends early!)
    for (let i = 0; i < 4; i++) {
      await simAo.stepDelivery({
        deliveryGenerator: (st) =>
          makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0, wicket: { type: 'BOWLED', dismissedRole: 'STRIKER' } }),
      });
    }

    const inn1Over3 = await db.prisma.prediction.findFirstOrThrow({
      where: { matchCycleId: c1Ao.id, inningsNumber: 1, overNumber: 3 },
    });
    const inn2Over1 = await db.prisma.prediction.findFirstOrThrow({
      where: { matchCycleId: c1Ao.id, inningsNumber: 2, overNumber: 1 },
    });
    expect(inn1Over3.status).toBe('VOIDED');
    expect(inn1Over3.pointsAwarded).toBe(0);
    expect(inn2Over1.status).toBe('PENDING'); // NOT voided!
  }, 15_000);

  it('rolls back terminal voiding when the delivery transaction fails', async () => {
    const matchId = newMatchId('void-rb');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Void Rollback', maxOvers: 2 });
    const sim = new SimulatorService(db.prisma, matchId);
    const fan = await signupFan('voidrb');
    const c1 = await db.prisma.matchCycle.findFirstOrThrow({ where: { matchId, cycleNumber: 1 } });

    for (let i = 0; i < 5; i++) {
      await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }) });
    }
    // Predict Over 2 + inject conflicting over_results for Over 1 so ball 6 rolls back!
    await db.prisma.prediction.create({
      data: { matchId, matchCycleId: c1.id, userId: fan.userId, inningsNumber: 1, overNumber: 2, bucket: 'BUCKET_0_5', status: 'PENDING' },
    });
    const inn1 = await db.prisma.innings.findFirstOrThrow({ where: { matchCycleId: c1.id, inningsNumber: 1 } });
    await db.prisma.overResult.create({
      data: { inningsId: inn1.id, matchCycleId: c1.id, inningsNumber: 1, overNumber: 1, status: 'COMPLETED', totalRuns: 99, actualBucket: 'BUCKET_11P' },
    });

    await expect(
      sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }) }),
    ).rejects.toBeInstanceOf(OverResultConflictError);

    const stillPending = await db.prisma.prediction.findFirstOrThrow({
      where: { matchCycleId: c1.id, inningsNumber: 1, overNumber: 2 },
    });
    expect(stillPending.status).toBe('PENDING');
  });

  it('computes competition ranking before pagination with deterministic user_id tie-breaking and recovers leaderboard.updated via reconciliation', async () => {
    const matchId = newMatchId('lb-tie');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'LB Tie & Reconcile', maxOvers: 1 });
    const sim = new SimulatorService(db.prisma, matchId);
    const c1 = await db.prisma.matchCycle.findFirstOrThrow({ where: { matchId, cycleNumber: 1 } });

    const f1 = await signupFan('tie1', 'Same Name');
    const f2 = await signupFan('tie2', 'Same Name');
    const f3 = await signupFan('tie3', 'Same Name');
    const sortedIds = [f1.userId, f2.userId, f3.userId].sort();

    // Seed identical SETTLED predictions (10 pts, 1 exact, 1 settled, identical name)
    await db.prisma.prediction.createMany({
      data: [f1, f2, f3].map((f) => ({
        matchId,
        matchCycleId: c1.id,
        userId: f.userId,
        inningsNumber: 1,
        overNumber: 1,
        bucket: 'BUCKET_0_5' as const,
        status: 'SETTLED' as const,
        pointsAwarded: 10,
      })),
    });

    // Paginate 1 row at a time: rank must remain 1 for ALL three, ordered deterministically by user_id ASC!
    const pages = await Promise.all(
      [0, 1, 2].map(async (offset) => {
        const res = await fetch(`${baseUrl}/api/matches/${matchId}/leaderboard?scope=cycle&limit=1&offset=${offset}`);
        return (await res.json()) as {
          cycleNumber: number;
          total: number;
          leaderboard: Array<{ rank: number; userId: string }>;
        };
      }),
    );
    expect(pages.map((p) => p.leaderboard[0]!.userId)).toStrictEqual(sortedIds);
    expect(pages.map((p) => p.leaderboard[0]!.rank)).toStrictEqual([1, 1, 1]);
    expect(pages[0]!.total).toBe(3);
    expect(pages[0]!.cycleNumber).toBe(1);

    // Missed post-commit notification recovery: commit 6 balls via detached sim, reconcile hub!
    const dataAccess = createPrismaWsDataAccess(db.prisma);
    const hub = new WebSocketHub(dataAccess, {
      heartbeatIntervalMs: 30_000,
      reconcileIntervalMs: 30_000,
      maxConnections: 10,
      maxConcurrentUpgrades: 10,
      maxPayloadBytes: 2_048,
      maxBufferedBytes: 1_048_576,
      replayBatchSize: 20,
      maxReplayBufferEvents: 50,
      maxConcurrentReplays: 5,
      allowedOrigins: [],
      shutdownCloseTimeoutMs: 500,
      maxUrlLength: 1_024,
    });
    await hub.ensureCoordinator(matchId);
    const sock = makeCaptureSocket();
    hub.registerConnection(sock as unknown as WebSocket, matchId, null, 0n);

    for (let i = 0; i < 6; i++) {
      await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }) });
    }
    await hub.reconcileMatch(matchId);

    const parsed = sock.sent.map((s) => JSON.parse(s) as { type: string; seq?: number });
    expect(parsed.filter((m) => m.type === 'ball').map((m) => m.seq)).toStrictEqual([1, 2, 3, 4, 5, 6]);
    expect(parsed.some((m) => m.type === 'leaderboard.updated')).toBe(true);
    await hub.close();
  });

  it('keeps GET /predictions/me reads separate from POST submission rate limit', async () => {
    const matchId = newMatchId('ratelim');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Rate Limit Audit', maxOvers: 2 });
    const fan = await signupFan('rl1');

    // 35 personal GET reads must ALL succeed (limit=120/min) AND leave POST quota untouched!
    for (let i = 0; i < 35; i++) {
      const r = await fetch(`${baseUrl}/api/matches/${matchId}/predictions/me`, {
        headers: { Authorization: `Bearer ${fan.token}` },
      });
      expect(r.status).toBe(200);
    }

    const postRes = await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    expect(postRes.status).toBe(201);
  });
});
