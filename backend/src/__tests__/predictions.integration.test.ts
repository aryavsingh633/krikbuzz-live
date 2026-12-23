import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { createAuthRateLimiter, type AuthRateLimiter } from '../middleware/auth-rate-limit.js';
import {
  PredictionSettlementConflictError,
  settlePredictionsForOver,
} from '../modules/predictions/index.js';
import type { DeliveryInput, InningsState } from '../modules/scoring/index.js';
import {
  ensureMatchInitialized,
  selectBowlerId,
  selectIncomingBatterId,
  SimulatorService,
  type GeneratedDelivery,
} from '../modules/simulator/index.js';
import {
  attachWebSocketServer,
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

const TEST_ENV = {
  jwtSecret: 'predictions-integration-test-secret-with-more-than-32-bytes',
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

describe('predictions, transactional settlement, leaderboard & WS invalidation (krikbuzz_test)', () => {
  const runId = randomUUID().slice(0, 8);
  const createdMatchIds: string[] = [];
  const createdEmails: string[] = [];
  let db: DatabaseHandle;
  let testDbUrl: string;
  let rateLimiter: AuthRateLimiter;
  let server: Server;
  let baseUrl: string;
  let wsBaseUrl: string;
  let wsHub: WebSocketHub;
  let wsServer: ReturnType<typeof attachWebSocketServer>;

  const newMatchId = (label: string) => {
    const id = `pred-${label}-${runId}`;
    createdMatchIds.push(id);
    return id;
  };

  async function signupFan(label: string): Promise<{ token: string; userId: string; name: string }> {
    const email = `pred-${label}-${runId}@example.com`;
    createdEmails.push(email);
    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'FanPassword123', name: `Fan ${label}` }),
    });
    const body = (await res.json()) as { token: string; user: { id: string; name: string } };
    expect(res.status).toBe(201);
    return { token: body.token, userId: body.user.id, name: body.user.name };
  }

  beforeAll(async () => {
    testDbUrl = getTestDatabaseUrl();
    db = createDatabase(testDbUrl);
    rateLimiter = createAuthRateLimiter({
      windowMs: TEST_ENV.authRateLimitWindowMs,
      maxIpRequests: TEST_ENV.authRateLimitMaxIp,
      maxLoginAccountRequests: TEST_ENV.authRateLimitMaxLoginAccount,
      maxConcurrentAuthOps: TEST_ENV.authMaxConcurrentBcrypt,
    });
    server = createServer(createApp({ prisma: db.prisma, env: TEST_ENV, rateLimiter }));
    const wsConfig = {
      heartbeatIntervalMs: 30_000,
      reconcileIntervalMs: 1_000,
      maxConnections: 50,
      maxConcurrentUpgrades: 20,
      maxPayloadBytes: 4_096,
      maxBufferedBytes: 1_048_576,
      replayBatchSize: 50,
      maxReplayBufferEvents: 100,
      maxConcurrentReplays: 10,
      allowedOrigins: ['http://localhost:5173'],
      shutdownCloseTimeoutMs: 1_000,
      maxUrlLength: 1_024,
    };
    const dataAccess = createPrismaWsDataAccess(db.prisma);
    wsHub = new WebSocketHub(dataAccess, wsConfig);
    wsHub.start();
    wsServer = attachWebSocketServer(server, wsHub, dataAccess, wsConfig);

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}/ws`;
  });

  afterAll(async () => {
    await wsServer?.close();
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

  it('enforces auth, validation, stale cycle guard, and parallel duplicate prevention', async () => {
    const matchId = newMatchId('api');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Pred API', maxOvers: 4 });
    const fan = await signupFan('api1');

    // 401 unauthenticated / bad JWT, 404 unknown match, 400 invalid/privileged body, 409 stale cycle
    expect(
      (
        await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
          method: 'POST',
          headers: { Authorization: 'Bearer bad.jwt.token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/matches/missing-match/predictions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10', pointsAwarded: 99 }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10', expectedCycleNumber: 99 }),
        })
      ).status,
    ).toBe(409);

    // Parallel duplicate submissions -> EXACTLY 1 succeeds (201), 4 fail (409)!
    const race = await Promise.all(
      [1, 2, 3, 4, 5].map(() =>
        fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
        }),
      ),
    );
    const statuses = race.map((r) => r.status).sort();
    expect(statuses).toStrictEqual([201, 409, 409, 409, 409]);

    // Distant future over (over 3 while at 0.0) rejected
    const farFuture = await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 3, bucket: '6-10' }),
    });
    expect(farFuture.status).toBe(409);
  }, 15_000);

  it('locks immediately on legal ball, WIDE, or NO_BALL and handles lock-ordering races cleanly', async () => {
    // Scenario A: WIDE locks over 1 while legalBalls stays 0; opens over 2!
    const matchWide = newMatchId('wide-lock');
    await ensureMatchInitialized(db.prisma, matchWide, { title: 'Wide Lock', maxOvers: 2 });
    const fan = await signupFan('lock1');
    const simWide = new SimulatorService(db.prisma, matchWide);

    await simWide.stepDelivery({
      deliveryGenerator: (st) =>
        makeDelivery(st, { extraType: 'WIDE', additionalRuns: 0, isBoundary: false, completedRuns: 0 }),
    });

    const lateOver1 = await fetch(`${baseUrl}/api/matches/${matchWide}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    expect(lateOver1.status).toBe(409);
    expect(((await lateOver1.json()) as { code: string }).code).toBe('OVER_LOCKED');

    // Over 2 is now open while Over 1 is in progress!
    const openOver2 = await fetch(`${baseUrl}/api/matches/${matchWide}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '0-5' }),
    });
    expect(openOver2.status).toBe(201);

    // Scenario B: NO_BALL locks over 1 immediately too!
    const matchNb = newMatchId('nb-lock');
    await ensureMatchInitialized(db.prisma, matchNb, { title: 'NB Lock', maxOvers: 2 });
    const simNb = new SimulatorService(db.prisma, matchNb);
    await simNb.stepDelivery({
      deliveryGenerator: (st) =>
        makeDelivery(st, { extraType: 'NO_BALL', battingRuns: 0, byeRuns: 0, legByeRuns: 0, isBoundary: false, completedRuns: 0 }),
    });
    const lateNb = await fetch(`${baseUrl}/api/matches/${matchNb}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '11+' }),
    });
    expect(lateNb.status).toBe(409);

    // Scenario C: Prediction holds `matches FOR UPDATE` lock BEFORE simulator delivers 0.1
    const matchRace = newMatchId('tx-race');
    await ensureMatchInitialized(db.prisma, matchRace, { title: 'TX Race', maxOvers: 2 });
    const simRace = new SimulatorService(db.prisma, matchRace);
    const holder = new pg.Client({ connectionString: testDbUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM matches WHERE id = $1 FOR UPDATE', [matchRace]);
      const simPromise = simRace.stepDelivery({
        deliveryGenerator: (st) =>
          makeDelivery(st, { extraType: 'NONE', battingRuns: 1, isBoundary: false, completedRuns: 1 }),
      });
      await holder.query('COMMIT');
      await simPromise;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    const afterSimLock = await fetch(`${baseUrl}/api/matches/${matchRace}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    expect(afterSimLock.status).toBe(409);
  });

  it('settles atomically (10/3/0, extras included, voided partial over), stays idempotent, isolates cycles, ranks ties & broadcasts leaderboard.updated', async () => {
    const matchId = newMatchId('settle');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Settle Test', maxOvers: 1 });
    const sim = new SimulatorService(db.prisma, matchId);
    await wsHub.attachSimulator(matchId, sim);

    const fanExact = await signupFan('exact');
    const fanAdj = await signupFan('adj');
    const fanMiss = await signupFan('miss');
    const fanTie = await signupFan('tie');

    // Open WS listener to verify non-ball leaderboard.updated does not touch ball seq!
    const ws = new WebSocket(`${wsBaseUrl}?matchId=${matchId}&since=0`);
    const wsMessages: Array<Record<string, unknown>> = [];
    ws.on('message', (raw) => {
      wsMessages.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });

    // Submit Cycle 1, Inn 1, Over 1 predictions:
    // Exact (11+ -> 10 pts), Tie (11+ -> 10 pts), Adj (6-10 -> 3 pts), Miss (0-5 -> 0 pts)
    const submit = (token: string, innings: number, over: number, bucket: string) =>
      fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ innings, over, bucket }),
      });

    expect((await submit(fanExact.token, 1, 1, '11+')).status).toBe(201);
    expect((await submit(fanTie.token, 1, 1, '11+')).status).toBe(201);
    expect((await submit(fanAdj.token, 1, 1, '6-10')).status).toBe(201);
    expect((await submit(fanMiss.token, 1, 1, '0-5')).status).toBe(201);

    // Score Over 1 with extras included: 1 WIDE (+1) + 1 NO_BALL+1 (+2) + 5 dots + 1 FOUR (+4) + 1 FOUR (+4) -> Wait: 6 legal = 2 fours + 4 dots = 8, plus Wd(1)+Nb(2) = 11 runs ("11+")!
    await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'WIDE', additionalRuns: 0, isBoundary: false, completedRuns: 0 }) });
    await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NO_BALL', battingRuns: 1, byeRuns: 0, legByeRuns: 0, isBoundary: false, completedRuns: 1 }) });
    for (let i = 0; i < 4; i++) {
      await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }) });
    }
    await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 4, isBoundary: true, completedRuns: 0 }) });
    await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 4, isBoundary: true, completedRuns: 0 }) });

    // Wait briefly for post-commit WS leaderboard.updated event!
    await new Promise((r) => setTimeout(r, 150));
    const lbEvents = wsMessages.filter((m) => m.type === 'leaderboard.updated');
    expect(lbEvents.length).toBe(1);
    expect(lbEvents[0]!.settledThroughSeq).toBe(8);
    expect(wsMessages.filter((m) => m.type === 'ball').map((b) => b.seq)).toStrictEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // Verify duplicate settlement is strictly a no-op!
    const cycle1 = await db.prisma.matchCycle.findFirstOrThrow({ where: { matchId, cycleNumber: 1 } });
    const dupRes = await db.prisma.$transaction((tx) =>
      settlePredictionsForOver(tx, {
        matchCycleId: cycle1.id,
        inningsNumber: 1,
        overNumber: 1,
        status: 'COMPLETED',
        actualBucket: '11+',
        settledAt: new Date(),
      }),
    );
    expect(dupRes).toEqual({ settledCount: 0, voidedCount: 0 });

    // Tampered conflicting bucket must throw PredictionSettlementConflictError!
    await expect(
      db.prisma.$transaction((tx) =>
        settlePredictionsForOver(tx, {
          matchCycleId: cycle1.id,
          inningsNumber: 1,
          overNumber: 1,
          status: 'COMPLETED',
          actualBucket: '0-5',
          settledAt: new Date(),
        }),
      ),
    ).rejects.toBeInstanceOf(PredictionSettlementConflictError);

    // Check leaderboard competition ranking (1, 1, 3, 4) and NO private fields (email/passwordHash)
    const lbRes = await fetch(`${baseUrl}/api/matches/${matchId}/leaderboard?scope=all`);
    expect(lbRes.status).toBe(200);
    const lbBody = (await lbRes.json()) as {
      leaderboard: Array<Record<string, unknown>>;
    };
    expect(lbBody.leaderboard.map((e) => [e.rank, e.points])).toStrictEqual([
      [1, 10],
      [1, 10],
      [3, 3],
      [4, 0],
    ]);
    for (const entry of lbBody.leaderboard) {
      expect(entry.email).toBeUndefined();
      expect(entry.passwordHash).toBeUndefined();
    }

    // Personal history privacy: fanMiss cannot see fanExact's predictions
    const myRes = await fetch(`${baseUrl}/api/matches/${matchId}/predictions/me`, {
      headers: { Authorization: `Bearer ${fanMiss.token}` },
    });
    const myBody = (await myRes.json()) as { predictions: Array<{ bucket: string; pointsAwarded: number }> };
    expect(myBody.predictions).toHaveLength(1);
    expect(myBody.predictions[0]!.bucket).toBe('0-5');
    expect(myBody.predictions[0]!.pointsAwarded).toBe(0);

    // Cycle 1 Innings 2 Over 1: predict, then chase 12 with TWO SIXES (incomplete over -> VOIDED, 0 pts!)
    expect((await submit(fanExact.token, 2, 1, '11+')).status).toBe(201);
    await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 6, isBoundary: true, completedRuns: 0 }) });
    await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 6, isBoundary: true, completedRuns: 0 }) });

    // Confirm VOIDED prediction is excluded from settledPredictions!
    const exactHistory = await fetch(`${baseUrl}/api/matches/${matchId}/predictions/me`, {
      headers: { Authorization: `Bearer ${fanExact.token}` },
    });
    const exactJson = (await exactHistory.json()) as {
      predictions: Array<{ cycleNumber: number; innings: number; status: string; pointsAwarded: number }>;
    };
    const voidedRow = exactJson.predictions.find((p) => p.innings === 2 && p.cycleNumber === 1);
    expect(voidedRow?.status).toBe('VOIDED');
    expect(voidedRow?.pointsAwarded).toBe(0);

    // Cycle 2 started automatically! Predict Over 1 of Cycle 2 for fanAdj (same user, new cycle!)
    expect((await submit(fanAdj.token, 1, 1, '0-5')).status).toBe(201);
    for (let i = 0; i < 6; i++) {
      await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }) });
    }

    // All-cycles leaderboard sums Cycle 1 (3) + Cycle 2 (10) = 13 for fanAdj -> rank #1!
    const allLb = (await (await fetch(`${baseUrl}/api/matches/${matchId}/leaderboard?scope=all`)).json()) as {
      leaderboard: Array<{ userId: string; points: number; rank: number }>;
    };
    expect(allLb.leaderboard[0]!.userId).toBe(fanAdj.userId);
    expect(allLb.leaderboard[0]!.points).toBe(13);

    // Current-cycle leaderboard shows ONLY Cycle 2 (fanAdj=10)
    const cycleLb = (await (await fetch(`${baseUrl}/api/matches/${matchId}/leaderboard?scope=cycle`)).json()) as {
      leaderboard: Array<{ userId: string; points: number }>;
    };
    expect(cycleLb.leaderboard).toHaveLength(1);
    expect(cycleLb.leaderboard[0]!.userId).toBe(fanAdj.userId);
    expect(cycleLb.leaderboard[0]!.points).toBe(10);

    ws.close();
  });

  it('settles 100+ predictions in a single fast set-based UPDATE inside stepDelivery', async () => {
    const matchId = newMatchId('perf100');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Perf 100', maxOvers: 1 });
    const sim = new SimulatorService(db.prisma, matchId);

    const cycle = await db.prisma.matchCycle.findFirstOrThrow({ where: { matchId, cycleNumber: 1 } });
    // Create 100 lightweight user records directly for settlement & leaderboard timing check
    const userIds: string[] = [];
    for (let i = 0; i < 100; i++) {
      const email = `perf-${i}-${runId}@example.com`;
      createdEmails.push(email);
      userIds.push(randomUUID());
    }
    await db.prisma.user.createMany({
      data: userIds.map((id, i) => ({
        id,
        email: `perf-${i}-${runId}@example.com`,
        name: `Perf Fan ${i}`,
        passwordHash: '$2b$04$abcdefghijklmnopqrstuv', // dummy non-login hash for perf fixture
        role: 'FAN',
      })),
    });
    const buckets = ['BUCKET_0_5', 'BUCKET_6_10', 'BUCKET_11P'] as const;
    await db.prisma.prediction.createMany({
      data: userIds.map((userId, i) => ({
        matchId,
        matchCycleId: cycle.id,
        userId,
        inningsNumber: 1,
        overNumber: 1,
        bucket: buckets[i % 3]!,
        status: 'PENDING',
      })),
    });

    // Deliver 5 dots, then measure the 6th ball (includes settling all 100 predictions!).
    for (let i = 0; i < 5; i++) {
      await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 1, isBoundary: false, completedRuns: 1 }) });
    }
    const settleStart = Date.now();
    const res = await sim.stepDelivery({ deliveryGenerator: (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 1, isBoundary: false, completedRuns: 1 }) });
    const settleTxMs = Date.now() - settleStart;

    expect(res.event.settledOver?.settledCount).toBe(100);

    const lbStart = Date.now();
    const lbRes = await fetch(`${baseUrl}/api/matches/${matchId}/leaderboard?scope=all&limit=50`);
    const lbMs = Date.now() - lbStart;
    expect(lbRes.status).toBe(200);
    const lbJson = (await lbRes.json()) as { total: number; leaderboard: Array<{ points: number }> };
    expect(lbJson.total).toBe(100);
    console.log(`[m4-perf] 100-prediction settlement tx=${settleTxMs}ms, leaderboard query HTTP=${lbMs}ms`);
  });
});
