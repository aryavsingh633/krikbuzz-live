import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import {
  DurableAiBudgetManager,
  type AiClient,
} from '../modules/ai/index.js';
import {
  AiCommentaryWorker,
  claimReadyCommentaryBatchAtomic,
  createCommentaryService,
  DEFERRED_BACKLOG_ERROR,
  enqueueCommentaryJobInTx,
  getCommentaryEligibilitySummary,
  inspectAiJobRecovery,
  reconcileDeferredCommentaryJobs,
  recoverHistoricalAiJobs,
} from '../modules/commentary/index.js';
import {
  AiInningsSummaryWorker,
  createInningsSummaryService,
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
  jwtSecret: 'ai-hardening-integration-secret-at-least-32-bytes',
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
  reconcileIntervalMs: 500,
  maxConnections: 200,
  maxConcurrentUpgrades: 100,
  maxPayloadBytes: 16_384,
  maxBufferedBytes: 1_048_576,
  replayBatchSize: 500,
  maxReplayBufferEvents: 500,
  maxConcurrentReplays: 50,
  allowedOrigins: [],
  shutdownCloseTimeoutMs: 2_000,
  maxUrlLength: 2_048,
};

/** Mock AI client honoring the compact `<d>` prompt and returning grounded compact `{"c":[...]}` JSON. */
function makeCompactMockAiClient(options: {
  delayMs?: number;
  batchSizes?: number[];
  failRateLimitOnce?: { active: boolean };
} = {}): AiClient {
  return {
    provider: 'groq',
    async completeChat(req) {
      if (options.delayMs) {
        await new Promise((r) => setTimeout(r, options.delayMs));
      }
      if (options.failRateLimitOnce?.active) {
        options.failRateLimitOnce.active = false;
        const { AiProviderError } = await import('../modules/ai/index.js');
        throw new AiProviderError('AI_RATE_LIMITED', 'Simulated 429', {
          retryable: true,
          statusCode: 429,
          provider: 'groq',
          safeDetail: 'PROVIDER_RATE_LIMITED',
          retryAfterMs: 1_000,
        });
      }
      const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
      const raw = userMsg.replace(/^<d>/, '').replace(/<\/d>$/, '');
      const items = JSON.parse(raw) as Array<{
        s: number;
        o: string;
        bt: string;
        b: string;
        bl: string;
        r: number;
        x?: string;
        xr?: number;
        tr?: number;
        bd?: number;
        w?: string;
        dp?: string;
        sc: string;
      }>;
      options.batchSizes?.push(items.length);
      const out = items.map((d) => {
        if (d.w) {
          return {
            s: d.s,
            t: `Wicket! ${d.dp ?? d.b} is out off ${d.bl}, ${d.bt} ${d.sc}.`,
          };
        }
        if (d.x === 'WIDE') {
          return {
            s: d.s,
            t: `Wide ball from ${d.bl}, ${d.bt} moves to ${d.sc}.`,
          };
        }
        if (d.x === 'NO_BALL') {
          return {
            s: d.s,
            t: `No ball from ${d.bl}, ${d.b} adds ${d.r} for ${d.bt}, ${d.sc}.`,
          };
        }
        if (d.x === 'BYE' || d.x === 'LEG_BYE') {
          return {
            s: d.s,
            t: `${d.x === 'BYE' ? 'Bye' : 'Leg bye'} runs for ${d.bt}, score ${d.sc}.`,
          };
        }
        if (d.r === 6) {
          return { s: d.s, t: `Six! ${d.b} hits ${d.bl}, ${d.bt} ${d.sc}.` };
        }
        if (d.r === 4) {
          return { s: d.s, t: `Four! ${d.b} scores 4 off ${d.bl}, ${d.bt} ${d.sc}.` };
        }
        return { s: d.s, t: `${d.b} takes ${d.r} off ${d.bl}, ${d.bt} ${d.sc}.` };
      });
      return {
        provider: 'groq',
        model: 'mock/compact-non-reasoning',
        content: JSON.stringify({ c: out }),
        totalTokens: 160 + items.length * 60,
      };
    },
  };
}

async function cleanupMatch(db: DatabaseHandle, matchId: string): Promise<void> {
  await db.prisma.aiCommentary.deleteMany({ where: { matchId } });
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

describe('AI Capacity Hardening — Atomic Batching, Recovery, Quota & Benchmark', () => {
  const runId = randomUUID().slice(0, 8);
  const isolatedProvider = 'openrouter' as const;
  const createdMatches: string[] = [];
  let db: DatabaseHandle;

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
  });

  afterAll(async () => {
    for (const m of createdMatches) {
      await cleanupMatch(db, m);
    }
    await db.prisma.aiUsageEvent.deleteMany({
      where: { model: { startsWith: `ach-${runId}` } },
    });
    await db.disconnect();
  });

  it('claims a ready 5-ball batch atomically on ONE worker without splitting across two instances', async () => {
    const matchId = `ach-batch-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Batch Test', maxOvers: 5 });
    const sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: true, maxAttempts: 3, maxPendingBacklog: 50 },
      { enabled: false, maxAttempts: 3 },
    );

    // 4 balls waiting < batchWaitMs -> NEITHER worker claims early!
    for (let i = 0; i < 4; i += 1) await sim.stepDelivery();
    const [earlyA, earlyB] = await Promise.all([
      claimReadyCommentaryBatchAtomic(db.prisma, { workerId: 'wA', batchSize: 5, batchWaitMs: 10_000, leaseMs: 30_000, matchId }),
      claimReadyCommentaryBatchAtomic(db.prisma, { workerId: 'wB', batchSize: 5, batchWaitMs: 10_000, leaseMs: 30_000, matchId }),
    ]);
    expect(earlyA.jobs).toHaveLength(0);
    expect(earlyB.jobs).toHaveLength(0);

    // 5th ball arrives -> exactly ONE worker claims ALL 5 (zero partial split!).
    await sim.stepDelivery();
    const [fullA, fullB] = await Promise.all([
      claimReadyCommentaryBatchAtomic(db.prisma, { workerId: 'wA', batchSize: 5, batchWaitMs: 10_000, leaseMs: 30_000, matchId }),
      claimReadyCommentaryBatchAtomic(db.prisma, { workerId: 'wB', batchSize: 5, batchWaitMs: 10_000, leaseMs: 30_000, matchId }),
    ]);
    const counts = [fullA.jobs.length, fullB.jobs.length].sort((a, b) => a - b);
    expect(counts).toEqual([0, 5]);
  });

  it('persists durable backlog eligibility across worker restarts and toggles without touching disabled-era deliveries', async () => {
    const matchId = `ach-loss-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Durable Eligibility Restart', maxOvers: 5 });

    // 1. Disabled-era delivery (seq 1) must NEVER get an ai_jobs row or be backfilled.
    const simDisabled = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 2 },
      { enabled: false, maxAttempts: 3 },
    );
    await simDisabled.stepDelivery();

    // 2. Enabled era with tiny active backlog cap=2: seq 2 & 3 active PENDING;
    //    seq 4 & 5 persisted durably as DEFERRED_BACKLOG_PRESSURE!
    const simEnabled = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: true, maxAttempts: 3, maxPendingBacklog: 2 },
      { enabled: false, maxAttempts: 3 },
    );
    await simEnabled.stepDelivery(); // seq 2 (active)
    await simEnabled.stepDelivery(); // seq 3 (active)
    await simEnabled.stepDelivery(); // seq 4 (durable deferred)
    await simEnabled.stepDelivery(); // seq 5 (durable deferred)

    const summaryBefore = await getCommentaryEligibilitySummary(db.prisma, matchId);
    expect(summaryBefore.pending).toBe(2);
    expect(summaryBefore.deferredBacklog).toBe(2);

    // 3. While active queue is full (2/2), deferred jobs are NOT promoted or claimed early.
    const blocked = await reconcileDeferredCommentaryJobs(db.prisma, {
      matchId,
      maxPendingBacklog: 2,
      limit: 5,
    });
    expect(blocked).toEqual({ promoted: 0, deferredBacklogCount: 2 });
    const deferredStillParked = await claimReadyCommentaryBatchAtomic(db.prisma, {
      workerId: 'w-park',
      batchSize: 5,
      batchWaitMs: 0,
      leaseMs: 10_000,
      matchId,
    });
    expect(deferredStillParked.jobs.map((j) => j.payload.seq).sort((a, b) => a - b)).toEqual([2, 3]);

    // 4. Simulate worker restart (brand-new worker instance created AFTER seq 2..5, NO eligibleSince!).
    const mockSvc = createCommentaryService({
      client: makeCompactMockAiClient(),
      model: 'mock/restart-recovery',
      timeoutMs: 5_000,
    });
    const restartedWorker = new AiCommentaryWorker(db.prisma, mockSvc, {
      enabled: true,
      hasCredentialsAndModel: true,
      batchSize: 2,
      batchWaitMs: 0,
      maxConcurrent: 1,
      leaseMs: 10_000,
      maxPendingBacklog: 2,
      matchId,
      workerId: 'w-restarted',
    });

    // Complete seq 2 & 3 (from the claimed active batch) by releasing lease & running restarted worker.
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET lease_until = clock_timestamp() - INTERVAL '1 second'
      WHERE payload->>'matchId' = ${matchId} AND status = 'PROCESSING'
    `;
    const firstPass = await restartedWorker.runOnce({ useAtomicBatchGate: true });
    expect(firstPass.completed).toBe(2);

    // 5. Headroom restored -> reconcileDeferredCommentaryJobs promotes seq 4 & 5 cleanly!
    const promoted = await reconcileDeferredCommentaryJobs(db.prisma, {
      matchId,
      maxPendingBacklog: 2,
      limit: 5,
    });
    expect(promoted).toEqual({ promoted: 2, deferredBacklogCount: 0 });
    const secondPass = await restartedWorker.runOnce({ useAtomicBatchGate: true });
    expect(secondPass.completed).toBe(2);

    const summaryAfter = await getCommentaryEligibilitySummary(db.prisma, matchId);
    expect(summaryAfter.completed).toBe(4);
    expect(summaryAfter.deferredBacklog).toBe(0);

    // Verify disabled-era seq 1 was NEVER enqueued or generated.
    const seq1Rows = await db.prisma.$queryRaw<Array<{ cnt: bigint }>>`
      SELECT COUNT(*)::bigint AS cnt FROM ai_jobs
      WHERE dedupe_key = ${`commentary:${matchId}:1`}
         OR (job_type = 'COMMENTARY' AND last_error = ${DEFERRED_BACKLOG_ERROR} AND payload->>'matchId' = ${matchId})
    `;
    expect(Number(seq1Rows[0]!.cnt)).toBe(0);
  });

  it('safely classifies and recovers quota/validation/expired jobs without touching permanent errors or existing outputs', async () => {
    const matchId = `ach-rec-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Historical Recovery', maxOvers: 5 });
    const sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 10 },
      { enabled: false, maxAttempts: 3 },
    );
    await sim.stepDelivery();
    const ball = await db.prisma.ballDelivery.findFirstOrThrow({ where: { matchId }, select: { id: true } });

    await db.prisma.$executeRaw`
      INSERT INTO ai_jobs (job_type, dedupe_key, payload, status, attempts, max_attempts, last_error, worker_id, lease_until)
      VALUES
        ('COMMENTARY', ${`commentary:${matchId}:101`}, ${JSON.stringify({ matchId, seq: 101 })}::jsonb, 'FAILED', 3, 3, 'BUDGET_GLOBAL_TPM_LIMIT', NULL, NULL),
        ('INNINGS_SUMMARY', ${`innings-summary:${randomUUID()}`}, ${JSON.stringify({ matchId, inningsId: randomUUID() })}::jsonb, 'FAILED', 3, 3, 'VALIDATION_Unsupported number "17"', NULL, NULL),
        ('COMMENTARY', ${`commentary:${matchId}:102`}, ${JSON.stringify({ matchId, seq: 102 })}::jsonb, 'PROCESSING', 1, 3, NULL, 'old-worker', clock_timestamp() - INTERVAL '5 minutes'),
        ('COMMENTARY', ${`commentary:${matchId}:103`}, ${JSON.stringify({ matchId, seq: 103 })}::jsonb, 'FAILED', 3, 3, 'AI_NOT_CONFIGURED', NULL, NULL),
        ('COMMENTARY', ${`commentary:${matchId}:1`}, ${JSON.stringify({ matchId, seq: 1 })}::jsonb, 'FAILED', 3, 3, 'BUDGET_GLOBAL_TPM_LIMIT', NULL, NULL)
    `;
    // Existing commentary for seq 1 must prevent seq 1's job from being reset!
    await db.prisma.aiCommentary.create({
      data: { matchId, seq: 1n, ballDeliveryId: ball.id, text: 'Existing valid line.', model: 'mock/orig' },
    });

    const inspection = await inspectAiJobRecovery(db.prisma, matchId);
    expect(inspection).toEqual({
      quotaFailed: 1,
      validationFailed: 1,
      expiredProcessing: 1,
      permanentFailed: 1,
      alreadyHasOutput: 1,
    });

    // Dry-run mutates 0 rows.
    const dry = await recoverHistoricalAiJobs(db.prisma, { scope: 'all', dryRun: true, matchId });
    expect(dry.recovered).toEqual({ quotaFailed: 0, validationFailed: 0, expiredProcessing: 0 });

    // Apply quota + expired + validation -> recovers 3, leaves permanent & seq 1 untouched!
    const applied = await recoverHistoricalAiJobs(db.prisma, { scope: 'all', dryRun: false, matchId, limit: 10 });
    expect(applied.recovered).toEqual({ quotaFailed: 1, validationFailed: 1, expiredProcessing: 1 });

    const remainingFailed = await db.prisma.$queryRaw<Array<{ dedupe_key: string; last_error: string }>>`
      SELECT dedupe_key, last_error FROM ai_jobs WHERE payload->>'matchId' = ${matchId} AND status = 'FAILED' ORDER BY dedupe_key
    `;
    expect(remainingFailed.map((r) => r.dedupe_key).sort()).toEqual([
      `commentary:${matchId}:1`,
      `commentary:${matchId}:103`,
    ]);
  });

  it('enforces shared durable TPM/concurrency interactive reserves across two manager instances and local 429 fallback', async () => {
    const cfg = {
      provider: isolatedProvider,
      maxRequestsPerMinute: 20,
      maxRequestsPerDay: 200,
      maxTokensPerMinute: 1_200,
      maxTokensPerDay: 50_000,
      maxConcurrent: 2,
      interactiveReservedRpm: 5,
      interactiveReservedRpd: 50,
      interactiveReservedTpm: 500,
      interactiveReservedConcurrent: 1,
    };
    const mgrA = new DurableAiBudgetManager(db.prisma, cfg, { pruneIntervalMs: 0 });
    const mgrB = new DurableAiBudgetManager(db.prisma, cfg, { pruneIntervalMs: 0 });

    // Background summary on A takes the 1 background concurrency slot; commentary on B is blocked!
    const sumA = await mgrA.tryAcquireAsync('innings_summary', 400, `ach-${runId}-sum`);
    expect(sumA.allowed).toBe(true);
    const commB = await mgrB.tryAcquireAsync('commentary', 200, `ach-${runId}-comm`);
    expect(commB.allowed).toBe(false);
    if (!commB.allowed) expect(commB.reason).toBe('CONCURRENCY_LIMIT');

    // Interactive Ask on B still gets the reserved concurrency slot!
    const askB = await mgrB.tryAcquireAsync('ask', 350, `ach-${runId}-ask`);
    expect(askB.allowed).toBe(true);

    if (sumA.allowed && sumA.reservation.settle) {
      await sumA.reservation.settle({ outcome: 'SUCCEEDED', actualTokens: 400, statusCode: 200 });
    }
    if (askB.allowed && askB.reservation.settle) {
      await askB.reservation.settle({ outcome: 'SUCCEEDED', actualTokens: 350, statusCode: 200 });
    }

    // TPM used = 750; background cap is 1200 - 500 = 700 -> BOTH commentary & summary blocked!
    expect((await mgrA.tryAcquireAsync('commentary', 100, `ach-${runId}-c2`)).allowed).toBe(false);
    expect((await mgrB.tryAcquireAsync('innings_summary', 100, `ach-${runId}-s2`)).allowed).toBe(false);

    // Interactive moderation still fits inside reserved 500 TPM (750 + 300 = 1050 <= 1200)!
    const modA = await mgrA.tryAcquireAsync('moderation', 300, `ach-${runId}-mod`);
    expect(modA.allowed).toBe(true);
    if (modA.allowed && modA.reservation.settle) {
      await modA.reservation.settle({ outcome: 'SUCCEEDED', actualTokens: 300, statusCode: 200 });
    }

    // Local fallback cooldown safeguard blocks immediately even before DB cooldown query.
    mgrA.recordProviderRateLimit(5_000);
    const blocked = await mgrA.tryAcquireAsync('commentary', 50, `ach-${runId}-c3`);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.reason).toBe('COOLDOWN_429');
  });

  it('runs a 2-instance, 50-client Redis + mocked AI benchmark verifying non-blocking delivery and batching', async () => {
    await db.prisma.aiUsageEvent.deleteMany({
      where: { provider: isolatedProvider, model: { startsWith: `ach-${runId}` } },
    });
    const matchId = `ach-bench-${runId}`;
    const prefix = `krikbuzz:ach-bench-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Hardening Benchmark', maxOvers: 20 });

    const rA: RedisManager = createRedisManager({ enabled: true, url: REDIS_URL, keyPrefix: prefix, connectTimeoutMs: 3_000, reconnectMaxDelayMs: 2_000, rateLimitFailOpen: false });
    const rB: RedisManager = createRedisManager({ enabled: true, url: REDIS_URL, keyPrefix: prefix, connectTimeoutMs: 3_000, reconnectMaxDelayMs: 2_000, rateLimitFailOpen: false });
    await Promise.all([rA.connect(), rB.connect()]);

    const da = createPrismaWsDataAccess(db.prisma);
    const tA = new RedisEventTransport(rA);
    const tB = new RedisEventTransport(rB);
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

    const clients: WebSocket[] = [];
    try {
      const portA = (sA.address() as AddressInfo).port;
      const portB = (sB.address() as AddressInfo).port;
      const ballSeqsPerClient: number[][] = Array.from({ length: 50 }, () => []);
      const latenciesMs: number[] = [];
      const commitTsBySeq = new Map<number, number>();
      const commReceived = new Set<number>();

      // Connect 50 clients (25 on A, 25 on B) BEFORE measuring live balls.
      await Promise.all(
        Array.from({ length: 50 }, (_, idx) => {
          const port = idx < 25 ? portA : portB;
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}`);
          clients.push(ws);
          ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8')) as { type: string; seq?: number; ballSeq?: number };
            if (msg.type === 'ball' && typeof msg.seq === 'number') {
              ballSeqsPerClient[idx]!.push(msg.seq);
              const sentAt = commitTsBySeq.get(msg.seq);
              if (sentAt !== undefined) latenciesMs.push(Date.now() - sentAt);
            } else if (msg.type === 'commentary' && typeof msg.ballSeq === 'number') {
              commReceived.add(msg.ballSeq);
            }
          });
          return new Promise<void>((resolve, reject) => {
            ws.once('open', () => resolve());
            ws.once('error', reject);
          });
        }),
      );
      await new Promise((r) => setTimeout(r, 150));

      const sim = new SimulatorService(
        db.prisma,
        matchId,
        { enabled: true, maxAttempts: 3, maxPendingBacklog: 100 },
        { enabled: false, maxAttempts: 3 },
      );
      await hubA.attachSimulator(matchId, sim);

      const budget = new DurableAiBudgetManager(
        db.prisma,
        {
          provider: isolatedProvider,
          maxRequestsPerMinute: 30,
          maxRequestsPerDay: 1_000,
          maxTokensPerMinute: 20_000,
          maxTokensPerDay: 200_000,
          maxConcurrent: 2,
          interactiveReservedRpm: 5,
          interactiveReservedRpd: 100,
          interactiveReservedTpm: 1_500,
          interactiveReservedConcurrent: 1,
        },
        { pruneIntervalMs: 0 },
      );
      const batchSizes: number[] = [];
      const failOnce = { active: true };
      const mockClient = makeCompactMockAiClient({ delayMs: 80, batchSizes, failRateLimitOnce: failOnce });
      const commSvc = createCommentaryService({
        client: mockClient,
        model: `ach-${runId}-bench-model`,
        timeoutMs: 5_000,
        budget,
      });
      const wA = new AiCommentaryWorker(
        db.prisma,
        commSvc,
        { enabled: true, hasCredentialsAndModel: true, batchSize: 5, batchWaitMs: 3_000, maxConcurrent: 1, leaseMs: 30_000, matchId, workerId: 'bench-wA' },
        (ev) => hubA.publishCommentary(ev),
      );
      const wB = new AiCommentaryWorker(
        db.prisma,
        commSvc,
        { enabled: true, hasCredentialsAndModel: true, batchSize: 5, batchWaitMs: 3_000, maxConcurrent: 1, leaseMs: 30_000, matchId, workerId: 'bench-wB' },
        (ev) => hubB.publishCommentary(ev),
      );

      // Deliver 15 live balls at 300ms accelerated cadence (total 750 client deliveries).
      const TOTAL_BALLS = 15;
      const stepGaps: number[] = [];
      let prevTs = 0;
      for (let i = 1; i <= TOTAL_BALLS; i += 1) {
        const ts = Date.now();
        if (prevTs > 0) stepGaps.push(ts - prevTs);
        prevTs = ts;
        commitTsBySeq.set(i, ts);
        await sim.stepDelivery();
        if (i % 5 === 0) {
          // Concurrent poll from both workers — atomic lock ensures NO split batch!
          await Promise.all([
            wA.runOnce({ useAtomicBatchGate: true }),
            wB.runOnce({ useAtomicBatchGate: true }),
          ]);
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // Allow the 429-retried batch to become runnable and recover cleanly.
      await db.prisma.$executeRaw`UPDATE ai_jobs SET run_after = clock_timestamp() WHERE payload->>'matchId' = ${matchId} AND status = 'PENDING'`;
      // Advance past simulated 1s 429 cooldown.
      await new Promise((r) => setTimeout(r, 1_100));
      for (let round = 0; round < 3; round += 1) {
        const [resA, resB] = await Promise.all([
          wA.runOnce({ useAtomicBatchGate: true }),
          wB.runOnce({ useAtomicBatchGate: true }),
        ]);
        if (resA.claimed + resB.claimed === 0) break;
      }

      await new Promise((r) => setTimeout(r, 400));

      // Verify ZERO missing, duplicate, or out-of-order deliveries across all 50 clients.
      let missing = 0;
      let duplicates = 0;
      let outOfOrder = 0;
      for (const seqs of ballSeqsPerClient) {
        const seen = new Set<number>();
        let prev = 0;
        for (const s of seqs) {
          if (seen.has(s)) duplicates += 1;
          seen.add(s);
          if (s < prev) outOfOrder += 1;
          prev = s;
        }
        if (seen.size !== TOTAL_BALLS) missing += TOTAL_BALLS - seen.size;
      }
      expect(missing).toBe(0);
      expect(duplicates).toBe(0);
      expect(outOfOrder).toBe(0);

      latenciesMs.sort((a, b) => a - b);
      const p50 = latenciesMs[Math.floor(latenciesMs.length * 0.5)] ?? 0;
      const p95 = latenciesMs[Math.floor(latenciesMs.length * 0.95)] ?? 0;
      const maxLat = latenciesMs[latenciesMs.length - 1] ?? 0;
      expect(maxLat).toBeLessThan(1_000);

      // Verify every single batch claimed all 5 balls (avg effective batch size = 5.0!).
      const avgBatch = batchSizes.reduce((s, x) => s + x, 0) / Math.max(1, batchSizes.length);
      expect(avgBatch).toBe(5);
      expect(commReceived.size).toBe(TOTAL_BALLS);

      console.log('[hardening-benchmark]', JSON.stringify({
        clients: 50,
        balls: TOTAL_BALLS,
        totalClientDeliveries: latenciesMs.length,
        missing,
        duplicates,
        outOfOrder,
        latencyP50Ms: p50,
        latencyP95Ms: p95,
        latencyMaxMs: maxLat,
        maxStepGapMs: Math.max(...stepGaps),
        commentaryBatchSizes: batchSizes,
        avgEffectiveBatchSize: avgBatch,
        commentaryDeliveredSeqs: commReceived.size,
      }));
    } finally {
      for (const ws of clients) ws.close();
      await Promise.all([wsA.close(), wsB.close()]);
      await Promise.all([
        new Promise<void>((r) => sA.close(() => r())),
        new Promise<void>((r) => sB.close(() => r())),
      ]);
      await Promise.all([rA.close(), rB.close()]);
    }
  }, 30_000);

  it('serializes concurrent enqueueCommentaryJobInTx and reconcileDeferredCommentaryJobs so active backlog never exceeds cap (F-06)', async () => {
    const matchId = `ach-f06-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'F-06 Concurrency', maxOvers: 20 });

    const cap = 4;
    const makePayload = (seq: number) => ({
      matchId,
      ballDeliveryId: randomUUID(),
      seq,
      cycleNumber: 1,
      inningsNumber: 1,
      overNumber: 1,
      ballInOver: 1,
      deliveryIndexInOver: 1,
      overNotation: '0.1',
      isLegal: true,
      battingTeamCode: 'IND',
      bowlingTeamCode: 'AUS',
      batter: 'R Sharma',
      nonStriker: 'V Kohli',
      bowler: 'M Starc',
      battingRuns: 1,
      extraType: 'NONE' as const,
      extraRuns: 0,
      totalRuns: 1,
      isBoundary: false,
      isWicket: false,
      wicketType: null,
      dismissedPlayer: null,
      scoreRunsAfter: seq,
      scoreWicketsAfter: 0,
      legalBallsAfter: seq,
      targetRuns: null,
      eventCode: 'SINGLE',
      otherSquadNames: [],
    });

    // Run 8 concurrent rounds starting at activeCount = cap - 1 with deferred rows waiting.
    for (let round = 0; round < 8; round += 1) {
      await db.prisma.$executeRaw`DELETE FROM ai_jobs WHERE payload->>'matchId' = ${matchId}`;
      const baseSeq = round * 100 + 1;
      for (let i = 0; i < cap - 1; i += 1) {
        await db.prisma.$transaction((tx) =>
          enqueueCommentaryJobInTx(tx, makePayload(baseSeq + i), {
            maxAttempts: 3,
            maxPendingBacklog: cap,
          }),
        );
      }
      // Seed 2 deferred backlog rows ready for promotion.
      for (let d = 0; d < 2; d += 1) {
        await db.prisma.$executeRaw`
          INSERT INTO ai_jobs (job_type, dedupe_key, payload, status, attempts, max_attempts, last_error, run_after)
          VALUES (
            'COMMENTARY',
            ${`commentary:${matchId}:${baseSeq + 50 + d}`},
            ${JSON.stringify(makePayload(baseSeq + 50 + d))}::jsonb,
            'PENDING', 0, 3, ${DEFERRED_BACKLOG_ERROR}, clock_timestamp() + INTERVAL '365 days'
          )
        `;
      }

      // Race enqueue vs two concurrent reconcilers right at cap - 1 headroom = 1.
      await Promise.all([
        db.prisma.$transaction((tx) =>
          enqueueCommentaryJobInTx(tx, makePayload(baseSeq + 90), {
            maxAttempts: 3,
            maxPendingBacklog: cap,
          }),
        ),
        reconcileDeferredCommentaryJobs(db.prisma, {
          matchId,
          maxPendingBacklog: cap,
          limit: 5,
        }),
        reconcileDeferredCommentaryJobs(db.prisma, {
          matchId,
          maxPendingBacklog: cap,
          limit: 5,
        }),
      ]);

      const activeRows = await db.prisma.$queryRaw<Array<{ cnt: bigint; total: bigint }>>`
        SELECT
          COUNT(*) FILTER (
            WHERE status = 'PROCESSING'
               OR (status = 'PENDING' AND COALESCE(last_error, '') <> ${DEFERRED_BACKLOG_ERROR})
          )::bigint AS cnt,
          COUNT(*)::bigint AS total
        FROM ai_jobs
        WHERE job_type = 'COMMENTARY'
          AND payload->>'matchId' = ${matchId}
      `;
      expect(Number(activeRows[0]?.cnt ?? 0n)).toBe(cap);
      // Every eligible job remains durably stored (cap - 1 + 2 deferred + 1 newly enqueued).
      expect(Number(activeRows[0]?.total ?? 0n)).toBe(cap + 2);
    }
  });

  it('defers both commentary and innings summary jobs on repeated HTTP 429 without burning retry attempts (Phase 14.1.2)', async () => {
    const matchId = `ach-429-${runId}`;
    createdMatches.push(matchId);
    await ensureMatchInitialized(db.prisma, matchId, { title: 'HTTP 429 Recovery', maxOvers: 20 });

    const sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: true, maxAttempts: 2, maxPendingBacklog: 10 },
      { enabled: false, maxAttempts: 2 },
    );
    await sim.stepDelivery();

    let mode: '429' | '401' | 'ok' = '429';
    const mock429Client: AiClient = {
      provider: 'groq',
      async completeChat(req) {
        const { AiProviderError } = await import('../modules/ai/index.js');
        if (mode === '429') {
          throw new AiProviderError('AI_RATE_LIMITED', 'Simulated 429', {
            retryable: true,
            statusCode: 429,
            provider: 'groq',
            safeDetail: 'PROVIDER_RATE_LIMITED',
            retryAfterMs: 1_000,
          });
        }
        if (mode === '401') {
          throw new AiProviderError('AI_HTTP_ERROR', 'Unauthorized', {
            retryable: false,
            statusCode: 401,
            provider: 'groq',
            safeDetail: 'INVALID_API_KEY',
          });
        }
        const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
        const items = JSON.parse(userMsg.replace(/^<d>/, '').replace(/<\/d>$/, '')) as Array<{
          s: number;
          b: string;
          bl: string;
          bt: string;
          r: number;
          sc: string;
          w?: string;
          dp?: string;
          x?: string;
        }>;
        return {
          content: JSON.stringify({
            c: items.map((d) => ({
              s: d.s,
              t: d.w
                ? `Wicket! ${d.dp ?? d.b} is out off ${d.bl}, ${d.bt} ${d.sc}.`
                : d.x === 'WIDE'
                  ? `Wide ball from ${d.bl}, ${d.bt} ${d.sc}.`
                  : `${d.b} takes ${d.r} off ${d.bl}, ${d.bt} ${d.sc}.`,
            })),
          }),
          model: 'test-429-model',
          provider: 'groq',
          totalTokens: 120,
        };
      },
    };

    const commSvc = createCommentaryService({
      client: mock429Client,
      model: 'test-429-model',
      timeoutMs: 5_000,
    });
    const commWorker = new AiCommentaryWorker(db.prisma, commSvc, {
      enabled: true,
      hasCredentialsAndModel: true,
      batchSize: 5,
      batchWaitMs: 200,
      maxConcurrent: 1,
      leaseMs: 30_000,
      maxAttempts: 2,
      matchId,
    });

    // Hit 4 consecutive HTTP 429s (> maxAttempts=2!): job MUST remain PENDING with attempts=0!
    for (let i = 0; i < 4; i += 1) {
      await db.prisma.$executeRaw`
        UPDATE ai_jobs SET run_after = clock_timestamp() - INTERVAL '1 second'
        WHERE payload->>'matchId' = ${matchId} AND job_type = 'COMMENTARY'
      `;
      const res = await commWorker.runOnce();
      expect(res.claimed).toBe(1);
      expect(res.deferred).toBe(1);
      expect(res.failed).toBe(0);
    }

    const after429Rows = await db.prisma.$queryRaw<
      Array<{ status: string; attempts: number; last_error: string }>
    >`
      SELECT status, attempts, last_error
      FROM ai_jobs
      WHERE payload->>'matchId' = ${matchId} AND job_type = 'COMMENTARY'
    `;
    expect(after429Rows[0]).toEqual({
      status: 'PENDING',
      attempts: 0,
      last_error: 'AI_RATE_LIMITED',
    });

    // Eligibility summary MUST count AI_RATE_LIMITED under deferredQuota.
    const elig = await getCommentaryEligibilitySummary(db.prisma, matchId);
    expect(elig.deferredQuota).toBe(1);
    expect(elig.failed).toBe(0);

    // Clear 429 -> job completes cleanly and persists canonical commentary!
    mode = 'ok';
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET run_after = clock_timestamp() - INTERVAL '1 second'
      WHERE payload->>'matchId' = ${matchId} AND job_type = 'COMMENTARY'
    `;
    const okRes = await commWorker.runOnce();
    expect(okRes.completed).toBe(1);
    const commCount = await db.prisma.aiCommentary.count({ where: { matchId } });
    expect(commCount).toBe(1);

    // Permanent error (HTTP 401) MUST still fail immediately even with attempts=0.
    await sim.stepDelivery();
    mode = '401';
    const failRes = await commWorker.runOnce();
    expect(failRes.failed).toBe(1);
    expect(failRes.deferred).toBe(0);

    // Verify innings summary worker also defers on HTTP 429 without burning attempts.
    const cycle = await db.prisma.matchCycle.findFirstOrThrow({
      where: { matchId },
      include: { innings: { where: { inningsNumber: 1 } } },
    });
    const inn = cycle.innings[0]!;
    await db.prisma.$executeRaw`
      UPDATE innings SET status = 'COMPLETED', completed_at = clock_timestamp() WHERE id = ${inn.id}::uuid
    `;
    await db.prisma.$executeRaw`
      INSERT INTO ai_jobs (job_type, dedupe_key, payload, status, attempts, max_attempts, run_after)
      VALUES (
        'INNINGS_SUMMARY'::"AiJobType",
        ${`innings-summary:${inn.id}`},
        ${JSON.stringify({ matchId, matchCycleId: cycle.id, cycleNumber: cycle.cycleNumber, inningsId: inn.id, inningsNumber: 1, terminalSeq: 2 })}::jsonb,
        'PENDING'::"AiJobStatus", 0, 2, clock_timestamp() - INTERVAL '1 second'
      )
    `;
    mode = '429';
    const sumWorker = new AiInningsSummaryWorker(
      db.prisma,
      createInningsSummaryService({ client: mock429Client, model: 'test-429-model', timeoutMs: 5_000 }),
      { enabled: true, hasCredentialsAndModel: true, pollIntervalMs: 500, leaseMs: 30_000, matchId },
    );
    for (let i = 0; i < 3; i += 1) {
      await db.prisma.$executeRaw`
        UPDATE ai_jobs SET run_after = clock_timestamp() - INTERVAL '1 second'
        WHERE job_type = 'INNINGS_SUMMARY' AND payload->>'matchId' = ${matchId}
      `;
      const sumRes = await sumWorker.runOnce();
      expect(sumRes.deferred).toBe(1);
      expect(sumRes.failed).toBe(0);
    }
    const sumJobRows = await db.prisma.$queryRaw<Array<{ status: string; attempts: number; last_error: string }>>`
      SELECT status, attempts, last_error FROM ai_jobs
      WHERE job_type = 'INNINGS_SUMMARY' AND payload->>'matchId' = ${matchId}
    `;
    expect(sumJobRows[0]).toEqual({
      status: 'PENDING',
      attempts: 0,
      last_error: 'AI_RATE_LIMITED',
    });
  });
});
