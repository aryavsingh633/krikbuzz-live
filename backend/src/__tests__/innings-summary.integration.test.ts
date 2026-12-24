import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { AiBudgetManager, type AiClient } from '../modules/ai/index.js';
import { enqueueCommentaryJobInTx } from '../modules/commentary/index.js';
import {
  AiInningsSummaryWorker,
  claimPendingInningsSummaryJobs,
  completeInningsSummaryJobAndPersist,
  createInningsSummaryService,
  enqueueInningsSummaryJobInTx,
  getInningsSummariesForMatch,
  type InningsSummaryContext,
} from '../modules/innings-summary/index.js';
import { createRedisManager, RedisEventTransport, type RedisManager } from '../modules/redis/index.js';
import { ensureMatchInitialized, SimulatorService } from '../modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from '../modules/websocket/index.js';
import { getTestDatabaseUrl } from './test-db.js';

const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

const BASE_ENV = {
  jwtSecret: 'g2-summary-integration-secret-at-least-32-bytes',
  jwtExpiresIn: '1h',
  jwtIssuer: 'krikbuzz-live',
  jwtAudience: 'krikbuzz-live-api',
  bcryptRounds: 4,
  trustProxy: false,
  authRateLimitWindowMs: 60_000,
  authRateLimitMaxIp: 100,
  authRateLimitMaxLoginAccount: 100,
  authMaxConcurrentBcrypt: 20,
};

const WS_CONFIG: WsConfig = {
  heartbeatIntervalMs: 30_000,
  reconcileIntervalMs: 1_000,
  maxConnections: 100,
  maxConcurrentUpgrades: 50,
  maxPayloadBytes: 16_384,
  maxBufferedBytes: 1_048_576,
  replayBatchSize: 500,
  maxReplayBufferEvents: 500,
  maxConcurrentReplays: 20,
  allowedOrigins: [],
  shutdownCloseTimeoutMs: 2_000,
  maxUrlLength: 2_048,
};

/** Builds a strictly grounded mock AI response directly from the compact <facts> prompt payload. */
function makeGroundedMockAiClient(opts: { delayMs?: number; onCall?: () => void } = {}): AiClient {
  return {
    provider: 'groq',
    async completeChat(req) {
      opts.onCall?.();
      if (opts.delayMs) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
      const userText = req.messages.find((m) => m.role === 'user')?.content ?? '';
      const rawJson = userText.replace(/^<facts>/, '').replace(/<\/facts>$/, '');
      const payload = JSON.parse(rawJson) as {
        inningsNumber: number;
        allowlistedFacts: Array<{ factId: string; category: string; factLine: string }>;
      };

      const picked: Array<{ factId: string; category: string; factLine: string }> = [];
      const usedCats = new Set<string>();
      for (const f of payload.allowlistedFacts) {
        if (usedCats.has(f.category)) continue;
        picked.push(f);
        usedCats.add(f.category);
        if (picked.length === 3) break;
      }

      const highlights = picked.map((f) => ({
        factId: f.factId,
        title: `Highlight ${f.factId.replace(/_/g, ' ').toLowerCase()}`,
        // Description cites the exact verified factLine so validation checks every number/player.
        description: f.factLine,
      }));

      return {
        provider: 'groq',
        model: 'mock/g2-summary',
        content: JSON.stringify({ highlights }),
        totalTokens: 650,
      };
    },
  };
}

async function cleanupMatch(db: DatabaseHandle, matchId: string): Promise<void> {
  await db.prisma.inningsSummary.deleteMany({ where: { matchId } });
  await db.prisma.$executeRaw`DELETE FROM ai_jobs WHERE payload->>'matchId' = ${matchId}`;
  const cycles = await db.prisma.matchCycle.findMany({ where: { matchId }, select: { id: true } });
  const cycleIds = cycles.map((c) => c.id);
    if (cycleIds.length > 0) {
      await db.prisma.prediction.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
      await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
      await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
    }
  await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
  await db.prisma.match.deleteMany({ where: { id: matchId } });
}

describe('Phase 12.2 (G2) — Innings Summary Persistence, Fencing, API & Redis', () => {
  const runId = randomUUID().slice(0, 8);
  const createdMatches: string[] = [];
  let db: DatabaseHandle;

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
  });

  afterAll(async () => {
    for (const m of createdMatches) {
      await cleanupMatch(db, m);
    }
    await db.disconnect();
  });

  it('completes 3 full match cycles producing exactly 6 canonical summaries with 3 highlights each', async () => {
    const matchId = `g2-3cyc-${runId}`;
    createdMatches.push(matchId);
    // 2-over T20 mini-format keeps 3 cycles fast while exercising real overs, chases & rollovers.
    await ensureMatchInitialized(db.prisma, matchId, { title: 'G2 Three Cycle', maxOvers: 2 });
    const sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 100 },
      { enabled: true, maxAttempts: 3 },
    );

    let completedCycles = 0;
    let steps = 0;
    while (completedCycles < 3 && steps < 180) {
      const r = await sim.stepDelivery();
      steps += 1;
      if (r.nextCycleCreated) completedCycles += 1;
    }
    expect(completedCycles).toBe(3);

    // Exactly 6 durable INNINGS_SUMMARY jobs created atomically (3 cycles x 2 innings).
    const jobCountRows = await db.prisma.$queryRaw<Array<{ cnt: bigint }>>`
      SELECT COUNT(*)::bigint AS cnt
      FROM ai_jobs
      WHERE job_type = 'INNINGS_SUMMARY' AND payload->>'matchId' = ${matchId}
    `;
    expect(Number(jobCountRows[0]!.cnt)).toBe(6);

    const mockAi = makeGroundedMockAiClient();
    const worker = new AiInningsSummaryWorker(
      db.prisma,
      createInningsSummaryService({ client: mockAi, model: 'mock/g2-summary', timeoutMs: 2_000 }),
      { enabled: true, hasCredentialsAndModel: true, pollIntervalMs: 500, leaseMs: 10_000, matchId },
    );

    let processed = 0;
    for (let i = 0; i < 8; i += 1) {
      const run = await worker.runOnce();
      processed += run.completed;
      if (run.claimed === 0) break;
    }
    expect(processed).toBe(6);

    const persisted = await db.prisma.inningsSummary.findMany({
      where: { matchId },
      orderBy: [{ terminalSeq: 'asc' }],
    });
    expect(persisted).toHaveLength(6);
    for (const s of persisted) {
      expect(Array.isArray(s.highlights)).toBe(true);
      expect((s.highlights as unknown[]).length).toBe(3);
    }

    // Current cycle (#4) is unfinished -> zero summary row generated for it.
    const cur = await getInningsSummariesForMatch(db.prisma, matchId);
    expect(cur.status).toBe('OK');
    if (cur.status === 'OK') {
      expect(cur.data.cycleNumber).toBe(4);
      expect(cur.data.summaries[0]!.summary).toBeNull();
    }

    // Historical cycle #1 & #3 return both completed summaries with exact cycle binding.
    for (const cyc of [1, 2, 3]) {
      const hist = await getInningsSummariesForMatch(db.prisma, matchId, cyc);
    expect(hist.status).toBe('OK');
      if (hist.status === 'OK') {
        expect(hist.data.cycleNumber).toBe(cyc);
        expect(hist.data.summaries).toHaveLength(2);
        expect(hist.data.summaries.every((e) => e.status === 'COMPLETED')).toBe(true);
      }
    }
  }, 30_000);

  it('prevents duplicate jobs, rejects stale fencing epochs, defers on quota exhaustion, and ignores commentary backlog', async () => {
    const matchId = `g2-fence-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'G2 Fencing', maxOvers: 1 });
    const sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: true, maxAttempts: 3, maxPendingBacklog: 100 },
      { enabled: true, maxAttempts: 2 },
    );

    // Finish innings 1 (creates 1 INNINGS_SUMMARY job + commentary jobs).
    let steps = 0;
    let firstInningsDone = false;
    while (!firstInningsDone && steps < 30) {
      const r = await sim.stepDelivery();
      steps += 1;
      firstInningsDone = r.nextInningsCreated;
    }
    expect(firstInningsDone).toBe(true);

    const inn1 = await db.prisma.innings.findFirstOrThrow({
      where: { matchCycle: { matchId }, inningsNumber: 1 },
      select: { id: true, matchCycleId: true },
    });

    // Duplicate enqueue for same inningsId is a no-op (deterministic dedupe_key).
    const dupInserted = await db.prisma.$transaction((tx) =>
      enqueueInningsSummaryJobInTx(
        tx,
        { matchId, matchCycleId: inn1.matchCycleId, cycleNumber: 1, inningsId: inn1.id, inningsNumber: 1, terminalSeq: 1 },
        { maxAttempts: 2 },
      ),
    );
    expect(dupInserted).toBe(false);

    // Enqueue extra COMMENTARY jobs so backlog exists, then prove summary worker is NOT starved!
    const ball = await db.prisma.ballDelivery.findFirstOrThrow({ where: { matchId }, select: { id: true, seq: true } });
    await db.prisma.$transaction((tx) =>
      enqueueCommentaryJobInTx(
        tx,
        {
          matchId,
          ballDeliveryId: ball.id,
          seq: Number(ball.seq) + 1000,
          cycleNumber: 1,
          inningsNumber: 1,
          overNumber: 1,
          ballInOver: 1,
          deliveryIndexInOver: 1,
          overNotation: '0.1',
          isLegal: true,
          battingTeamCode: 'IND',
          bowlingTeamCode: 'AUS',
          batter: 'A',
          nonStriker: 'B',
          bowler: 'C',
          battingRuns: 0,
          extraType: 'NONE',
          extraRuns: 0,
          totalRuns: 0,
          isBoundary: false,
          isWicket: false,
          wicketType: null,
          dismissedPlayer: null,
          scoreRunsAfter: 0,
          scoreWicketsAfter: 0,
          legalBallsAfter: 1,
          eventCode: '0',
          targetRuns: null,
        },
        { maxAttempts: 2, maxPendingBacklog: 100 },
      ),
    );

    // 1. Quota exhaustion defers WITHOUT consuming retry attempts.
    const exhaustedBudget = new AiBudgetManager({
      provider: 'groq',
      maxRequestsPerMinute: 0,
      maxRequestsPerDay: 0,
      maxTokensPerMinute: 0,
      maxConcurrent: 0,
      interactiveReservedRpm: 0,
      interactiveReservedRpd: 0,
    });
    const deferWorker = new AiInningsSummaryWorker(
      db.prisma,
      createInningsSummaryService({
        client: makeGroundedMockAiClient(),
        model: 'mock/m',
        timeoutMs: 1_000,
        budget: exhaustedBudget,
      }),
      { enabled: true, hasCredentialsAndModel: true, pollIntervalMs: 500, leaseMs: 10_000, matchId },
    );
    const deferred = await deferWorker.runOnce();
    expect(deferred.deferred).toBe(1);
    expect(deferred.failed).toBe(0);
    const apiDeferred = await getInningsSummariesForMatch(db.prisma, matchId, 1);
    expect(apiDeferred.status).toBe('OK');
    if (apiDeferred.status === 'OK') {
      expect(apiDeferred.data.summaries[0]!.status).toBe('UNAVAILABLE');
      expect(apiDeferred.data.summaries[0]!.attempts).toBe(0);
    }

    // 2. Concurrent claims via SKIP LOCKED return disjoint ownership; expired reclaim fences stale worker.
    await db.prisma.$executeRaw`UPDATE ai_jobs SET run_after = clock_timestamp() WHERE job_type = 'INNINGS_SUMMARY' AND payload->>'matchId' = ${matchId}`;
    const [claimA, claimB] = await Promise.all([
      claimPendingInningsSummaryJobs(db.prisma, { workerId: 's-A', limit: 1, leaseMs: 10_000, matchId }),
      claimPendingInningsSummaryJobs(db.prisma, { workerId: 's-B', limit: 1, leaseMs: 10_000, matchId }),
    ]);
    expect(claimA.length + claimB.length).toBe(1);
    const winner = claimA[0] ?? claimB[0]!;

    // Invalid AI output fails validation and triggers retry without persisting bad summary.
    const badClient: AiClient = {
      provider: 'groq',
      async completeChat() {
        return { provider: 'groq', model: 'mock/bad', content: '{"highlights":[{"factId":"FAKE","title":"Bad","description":"Invented 999 runs record"}]}' };
      },
    };
    const badCtx: InningsSummaryContext = {
      snapshot: {
        matchId,
        cycleNumber: 1,
        inningsNumber: 1,
        battingTeam: { code: 'IND', name: 'India' },
        bowlingTeam: { code: 'AUS', name: 'Australia' },
        totalRuns: 0,
        wickets: 0,
        legalBalls: 0,
        maxOvers: 1,
        overs: '0.0',
        runRate: null,
        extras: { total: 0, wides: 0, noBalls: 0, byes: 0, legByes: 0 },
        targetRuns: null,
        chaseOutcome: null,
        marginText: null,
        completionReason: 'OVERS_COMPLETED',
        terminalSeq: 1,
        boundaries: { fours: 0, sixes: 0 },
        highestScorer: null,
        bestBowler: null,
        highestCompletedOver: null,
      },
      allowlistedFacts: [],
      allPlayerNames: [],
      allTeamCodes: ['IND', 'AUS'],
      allTeamNames: ['India', 'Australia'],
      battingPerformances: [],
      bowlingPerformances: [],
    };
    const badRes = await createInningsSummaryService({
      client: badClient,
      model: 'mock/bad',
      timeoutMs: 1_000,
    }).generateSummary(badCtx);
    expect(badRes.ok).toBe(false);

    // Expire winner's lease and reclaim with worker s-C; stale winner write MUST return null!
    await db.prisma.$executeRaw`UPDATE ai_jobs SET lease_until = clock_timestamp() - INTERVAL '1 second' WHERE id = ${winner.id}::uuid`;
    const reclaimed = await claimPendingInningsSummaryJobs(db.prisma, { workerId: 's-C', limit: 1, leaseMs: 10_000, matchId });
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]!.fencingEpoch).toBeGreaterThan(winner.fencingEpoch);

    const dummyHighlights = [
      { factId: 'F1', category: 'innings_total' as const, title: 'T1', description: 'Valid description one.', factLine: 'L1' },
      { factId: 'F2', category: 'boundaries' as const, title: 'T2', description: 'Valid description two.', factLine: 'L2' },
      { factId: 'F3', category: 'extras' as const, title: 'T3', description: 'Valid description three.', factLine: 'L3' },
    ];
    const dummySnap = {
      matchId, cycleNumber: 1, inningsNumber: 1 as const,
      battingTeam: { code: 'IND', name: 'India' }, bowlingTeam: { code: 'AUS', name: 'Australia' },
      totalRuns: 0, wickets: 0, legalBalls: 0, maxOvers: 1, overs: '0.0', runRate: null,
      extras: { total: 0, wides: 0, noBalls: 0, byes: 0, legByes: 0 },
      targetRuns: null, chaseOutcome: null, marginText: null, completionReason: 'OVERS_COMPLETED' as const,
      terminalSeq: winner.payload.terminalSeq, boundaries: { fours: 0, sixes: 0 },
      highestScorer: null, bestBowler: null, highestCompletedOver: null,
    };

    const staleSave = await completeInningsSummaryJobAndPersist(db.prisma, {
      job: winner,
      workerId: winner.workerId,
      highlights: dummyHighlights,
      snapshot: dummySnap,
      provider: 'groq',
      model: 'mock/stale',
    });
    expect(staleSave).toBeNull();
    expect(await db.prisma.inningsSummary.count({ where: { matchId } })).toBe(0);
  });

  it('delivers innings.summary from Backend A to WS client on Backend B via Redis with API validation', async () => {
    const matchId = `g2-redis-${runId}`;
    const prefix = `krikbuzz:g2-test-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'G2 Redis', maxOvers: 1 });
    const sim = new SimulatorService(db.prisma, matchId, { enabled: false, maxAttempts: 3, maxPendingBacklog: 10 }, { enabled: true, maxAttempts: 3 });
    let steps = 0;
    while (steps < 25) {
      const r = await sim.stepDelivery();
      steps += 1;
      if (r.nextInningsCreated) break;
    }

    const rA: RedisManager = createRedisManager({ enabled: true, url: REDIS_URL, keyPrefix: prefix, connectTimeoutMs: 3_000, reconnectMaxDelayMs: 2_000, rateLimitFailOpen: false });
    const rB: RedisManager = createRedisManager({ enabled: true, url: REDIS_URL, keyPrefix: prefix, connectTimeoutMs: 3_000, reconnectMaxDelayMs: 2_000, rateLimitFailOpen: false });
    await Promise.all([rA.connect(), rB.connect()]);

    const tA = new RedisEventTransport(rA);
    const tB = new RedisEventTransport(rB);
    const da = createPrismaWsDataAccess(db.prisma);
    const hubA = new WebSocketHub(da, WS_CONFIG, tA);
    const hubB = new WebSocketHub(da, WS_CONFIG, tB);
    await Promise.all([hubA.startTransport(), hubB.startTransport()]);

    const sA: Server = createServer(createApp({ prisma: db.prisma, env: BASE_ENV, redis: rA }));
    const sB: Server = createServer(createApp({ prisma: db.prisma, env: BASE_ENV, redis: rB }));
    const wsA = attachWebSocketServer(sA, hubA, da, WS_CONFIG);
    const wsB = attachWebSocketServer(sB, hubB, da, WS_CONFIG);
    await Promise.all([
      new Promise<void>((res) => sA.listen(0, '127.0.0.1', res)),
      new Promise<void>((res) => sB.listen(0, '127.0.0.1', res)),
    ]);

    try {
      const portA = (sA.address() as AddressInfo).port;
      const portB = (sB.address() as AddressInfo).port;

      // Bad query / unknown match / missing cycle validation checks.
      expect((await fetch(`http://127.0.0.1:${portA}/api/matches/${matchId}/innings-summaries?cycle=abc`)).status).toBe(400);
      expect((await fetch(`http://127.0.0.1:${portA}/api/matches/${matchId}/innings-summaries?cycle=99`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${portA}/api/matches/does-not-exist/innings-summaries`)).status).toBe(404);

      const clientB = new WebSocket(`ws://127.0.0.1:${portB}/ws?matchId=${matchId}`);
      const gotSummaries: Array<{ cycleNumber: number; inningsNumber: number; id: string }> = [];
      clientB.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; cycleNumber?: number; inningsNumber?: number; summary?: { id: string } };
        if (msg.type === 'innings.summary' && msg.summary) {
          gotSummaries.push({ cycleNumber: msg.cycleNumber!, inningsNumber: msg.inningsNumber!, id: msg.summary.id });
        }
      });
      await new Promise<void>((r) => clientB.once('open', () => r()));
      await new Promise((r) => setTimeout(r, 200));

      // Backend A runs summary worker and publishes over Redis Pub/Sub.
      const workerA = new AiInningsSummaryWorker(
        db.prisma,
        createInningsSummaryService({ client: makeGroundedMockAiClient(), model: 'mock/g2-summary', timeoutMs: 2_000 }),
        { enabled: true, hasCredentialsAndModel: true, pollIntervalMs: 500, leaseMs: 10_000, matchId },
        (ev) => hubA.publishInningsSummary(ev),
      );
      const run = await workerA.runOnce();
      expect(run.completed).toBe(1);

      await new Promise((r) => setTimeout(r, 400));
      expect(gotSummaries).toHaveLength(1);
      expect(gotSummaries[0]).toMatchObject({ cycleNumber: 1, inningsNumber: 1 });
      expect(tA.getMetrics().ignoredSelf).toBeGreaterThanOrEqual(1);

      // Both A and B retrieve the exact same persisted summary over HTTP.
      const [resA, resB] = await Promise.all([
        fetch(`http://127.0.0.1:${portA}/api/matches/${matchId}/innings-summaries`),
        fetch(`http://127.0.0.1:${portB}/api/matches/${matchId}/innings-summaries`),
      ]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(await resA.json()).toStrictEqual(await resB.json());

      clientB.close();
    } finally {
      await Promise.all([wsA.close(), wsB.close()]);
      await Promise.all([
        new Promise<void>((r) => sA.close(() => r())),
        new Promise<void>((r) => sB.close(() => r())),
      ]);
      await Promise.all([rA.close(), rB.close()]);
    }
  });

  it('prevents orphan jobs on rollback, recovers crashed claims, and reconciles missed broadcasts', async () => {
    const matchId = `g2-audit-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'G2 Audit Edge Cases', maxOvers: 1 });
    const sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 10 },
      { enabled: true, maxAttempts: 3 },
    );

    let steps = 0;
    while (steps < 25) {
      const r = await sim.stepDelivery();
      steps += 1;
      if (r.nextInningsCreated) break;
    }

    // 1. Atomic rollback test: enqueue job then force rollback -> zero orphan jobs created!
    const fakeInningsId = randomUUID();
    await expect(
      db.prisma.$transaction(async (tx) => {
        await enqueueInningsSummaryJobInTx(
          tx,
          { matchId, matchCycleId: randomUUID(), cycleNumber: 9, inningsId: fakeInningsId, inningsNumber: 1, terminalSeq: 99 },
          { maxAttempts: 3 },
        );
        throw new Error('simulated tx failure after enqueue');
      }),
    ).rejects.toThrow('simulated tx failure after enqueue');
    const orphanCount = await db.prisma.$queryRaw<Array<{ cnt: bigint }>>`
      SELECT COUNT(*)::bigint AS cnt FROM ai_jobs WHERE dedupe_key = ${`innings-summary:${fakeInningsId}`}
    `;
    expect(Number(orphanCount[0]!.cnt)).toBe(0);

    // 2. Simulate crash after AI succeeded but before DB persistence (expired claim with 0 summary rows).
    const crashedClaim = await claimPendingInningsSummaryJobs(db.prisma, {
      workerId: 'crashed-worker',
      limit: 1,
      leaseMs: 1_000,
      matchId,
    });
    expect(crashedClaim).toHaveLength(1);
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET lease_until = clock_timestamp() - INTERVAL '2 seconds' WHERE id = ${crashedClaim[0]!.id}::uuid
    `;

    // Recovery worker reclaims, persists canonical summary WITHOUT calling hub.publishInningsSummary().
    const recoveredWorker = new AiInningsSummaryWorker(
      db.prisma,
      createInningsSummaryService({ client: makeGroundedMockAiClient(), model: 'mock/g2-recovered', timeoutMs: 2_000 }),
      { enabled: true, hasCredentialsAndModel: true, pollIntervalMs: 500, leaseMs: 10_000, matchId },
    );
    const recovered = await recoveredWorker.runOnce();
    expect(recovered.completed).toBe(1);
    expect(await db.prisma.inningsSummary.count({ where: { matchId } })).toBe(1);

    // 3. Independent WS reconciliation recovers missed persisted summary (e.g. Redis outage) with zero dupes.
    const da = createPrismaWsDataAccess(db.prisma);
    const hub = new WebSocketHub(da, WS_CONFIG);
    const server = createServer(createApp({ prisma: db.prisma, env: BASE_ENV }));
    const wsServer = attachWebSocketServer(server, hub, da, WS_CONFIG);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as AddressInfo).port;
      const client = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}`);
      const seenSummaryIds: string[] = [];
      client.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; summary?: { id: string } };
        if (msg.type === 'innings.summary' && msg.summary?.id) seenSummaryIds.push(msg.summary.id);
      });
      await new Promise<void>((r) => client.once('open', () => r()));
      await new Promise((r) => setTimeout(r, 100));

      // First reconcile seeds cursor (does NOT spam historical summary already committed before connect).
      expect(await hub.reconcileInningsSummaries(matchId)).toBe(0);
      // Now simulate a newly committed summary whose Redis publish failed by clearing recentSummaryIds & backdating cursor.
      (hub as unknown as { recentSummaryIds: Map<string, Set<string>> }).recentSummaryIds.get(matchId)?.clear();
      expect(await hub.reconcileInningsSummaries(matchId)).toBe(1);
      // Calling reconcile again inside overlap window MUST NOT emit a duplicate!
      expect(await hub.reconcileInningsSummaries(matchId)).toBe(0);
      await new Promise((r) => setTimeout(r, 150));
      expect(seenSummaryIds).toHaveLength(1);
      client.close();
    } finally {
      await wsServer.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
