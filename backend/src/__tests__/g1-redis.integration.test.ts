import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { createAiClient, DurableAiBudgetManager } from '../modules/ai/index.js';
import { createChatModerator } from '../modules/chat/index.js';
import {
  claimPendingCommentaryJobs,
  completeCommentaryJobAndPersist,
  enqueueCommentaryJobInTx,
} from '../modules/commentary/index.js';
import { parseEnv } from '../config/env.js';
import {
  createRedisManager,
  hashRateLimitIdentity,
  parseRealtimeEnvelope,
  redactRedisUrl,
  RedisEventTransport,
  type RedisManager,
} from '../modules/redis/index.js';
import {
  ensureMatchInitialized,
  SimulatorScheduler,
  SimulatorService,
} from '../modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from '../modules/websocket/index.js';
import { getTestDatabaseUrl } from './test-db.js';

const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

const BASE_ENV = {
  jwtSecret: 'g1-redis-integration-secret-at-least-32-bytes-long',
  jwtExpiresIn: '1h',
  jwtIssuer: 'krikbuzz-live',
  jwtAudience: 'krikbuzz-live-api',
  bcryptRounds: 4,
  trustProxy: false,
  authRateLimitWindowMs: 60_000,
  authRateLimitMaxIp: 100,
  authRateLimitMaxLoginAccount: 100,
  authMaxConcurrentBcrypt: 20,
  aiProvider: 'groq' as const,
  groqApiKey: 'mock-key',
  groqBaseUrl: 'https://api.groq.com/openai/v1',
  groqModerationModel: 'openai/gpt-oss-20b',
  groqCommentaryModel: 'openai/gpt-oss-20b',
  groqAskModel: 'openai/gpt-oss-20b',
};

const WS_CONFIG: WsConfig = {
  heartbeatIntervalMs: 30_000,
  reconcileIntervalMs: 1_000,
  maxConnections: 200,
  maxConcurrentUpgrades: 100,
  maxPayloadBytes: 16_384,
  maxBufferedBytes: 1_048_576,
  replayBatchSize: 500,
  maxReplayBufferEvents: 500,
  maxConcurrentReplays: 20,
  allowedOrigins: [],
  shutdownCloseTimeoutMs: 2_000,
  maxUrlLength: 2_048,
};

function waitForEvent<T>(
  ws: WebSocket,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WS event after ${timeoutMs}ms`));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed as T);
      }
    };
    ws.on('message', onMsg);
  });
}

describe('Phase 12.1 G1 — Redis Pub/Sub & Multi-Instance Scaling', () => {
  const runId = randomUUID().slice(0, 8);
  const matchId = `g1-test-${runId}`;
  const prefix = `krikbuzz:test-g1-${runId}`;
  const fanEmail = `g1-fan-${runId}@example.com`;

  let db: DatabaseHandle;
  let redisA: RedisManager;
  let redisB: RedisManager;
  let transportA: RedisEventTransport;
  let transportB: RedisEventTransport;
  let hubA: WebSocketHub;
  let hubB: WebSocketHub;
  let serverA: Server;
  let serverB: Server;
  let wsServerA: ReturnType<typeof attachWebSocketServer>;
  let wsServerB: ReturnType<typeof attachWebSocketServer>;
  let urlA: string;
  let urlB: string;
  let wsUrlA: string;
  let wsUrlB: string;
  let simA: SimulatorService;
  let simB: SimulatorService;
  let fanToken = '';

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    await ensureMatchInitialized(db.prisma, matchId, { title: 'G1 Two-Instance Test', maxOvers: 20 });

    const redisCfg = {
      enabled: true,
      url: REDIS_URL,
      keyPrefix: prefix,
      connectTimeoutMs: 5_000,
      reconnectMaxDelayMs: 2_000,
      rateLimitFailOpen: false,
    };
    redisA = createRedisManager(redisCfg);
    redisB = createRedisManager(redisCfg);
    await Promise.all([redisA.connect(), redisB.connect()]);

    transportA = new RedisEventTransport(redisA);
    transportB = new RedisEventTransport(redisB);

    const da = createPrismaWsDataAccess(db.prisma);
    hubA = new WebSocketHub(da, WS_CONFIG, transportA);
    hubB = new WebSocketHub(da, WS_CONFIG, transportB);

    simA = new SimulatorService(db.prisma, matchId, { enabled: false, maxAttempts: 3, maxPendingBacklog: 200 });
    simB = new SimulatorService(db.prisma, matchId, { enabled: false, maxAttempts: 3, maxPendingBacklog: 200 });
    await Promise.all([simA.recover(), simB.recover()]);

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          model: 'mock/g1',
          usage: { total_tokens: 120 },
          choices: [{ message: { content: '{"allowed":true,"category":"SAFE"}' } }],
        }),
        { status: 200 },
      );
    const sharedClient = createAiClient(
      { provider: 'groq', apiKey: 'mock-key', baseUrl: 'https://api.groq.com/openai/v1' },
      mockFetch,
    );

    const makeMod = () =>
      createChatModerator({
        client: sharedClient,
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        timeoutMs: 5_000,
        maxConcurrent: 5,
      });

    const appA = createApp({
      prisma: db.prisma,
      env: BASE_ENV,
      redis: redisA,
      chatModerator: makeMod(),
      onChatMessageCommitted: (ev) => hubA.publishChatMessage(ev),
      demoSimulatorService: simA,
    });
    const appB = createApp({
      prisma: db.prisma,
      env: BASE_ENV,
      redis: redisB,
      chatModerator: makeMod(),
      onChatMessageCommitted: (ev) => hubB.publishChatMessage(ev),
      demoSimulatorService: simB,
    });

    serverA = createServer(appA);
    serverB = createServer(appB);
    await hubA.attachSimulator(matchId, simA);
    await hubB.ensureCoordinator(matchId);
    await Promise.all([hubA.startTransport(), hubB.startTransport()]);
    hubA.start();
    hubB.start();
    wsServerA = attachWebSocketServer(serverA, hubA, da, WS_CONFIG);
    wsServerB = attachWebSocketServer(serverB, hubB, da, WS_CONFIG);

    await Promise.all([
      new Promise<void>((resolve) => serverA.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve)),
    ]);

    const portA = (serverA.address() as AddressInfo).port;
    const portB = (serverB.address() as AddressInfo).port;
    urlA = `http://127.0.0.1:${portA}`;
    urlB = `http://127.0.0.1:${portB}`;
    wsUrlA = `ws://127.0.0.1:${portA}/ws?matchId=${matchId}`;
    wsUrlB = `ws://127.0.0.1:${portB}/ws?matchId=${matchId}`;

    const signup = await fetch(`${urlA}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: fanEmail, password: 'FanPassword123!', name: 'G1 Fan' }),
    });
    fanToken = ((await signup.json()) as { token: string }).token;
  });

  afterAll(async () => {
    await Promise.allSettled([wsServerA?.close(), wsServerB?.close()]);
    await Promise.allSettled([
      serverA ? new Promise<void>((r) => serverA.close(() => r())) : Promise.resolve(),
      serverB ? new Promise<void>((r) => serverB.close(() => r())) : Promise.resolve(),
    ]);
    await Promise.allSettled([redisA?.close(), redisB?.close()]);

    await db.prisma.chatMessage.deleteMany({ where: { matchId } });
    await db.prisma.prediction.deleteMany({ where: { matchId } });
    await db.prisma.aiCommentary.deleteMany({ where: { matchId } });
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
    await db.prisma.user.deleteMany({ where: { email: fanEmail } });
    await db.prisma.aiUsageEvent.deleteMany({ where: { model: { startsWith: prefix } } });
    await db.disconnect();
  });

  it('redacts Redis credentials and rejects malformed Pub/Sub envelopes', () => {
    expect(redactRedisUrl('redis://alice:supersecret@127.0.0.1:6379/0')).toBe(
      'redis://***:***@127.0.0.1:6379/0',
    );
    expect(parseRealtimeEnvelope('not json')).toBeNull();
    expect(parseRealtimeEnvelope(JSON.stringify({ version: 2, type: 'ball' }))).toBeNull();
    expect(
      parseRealtimeEnvelope(
        JSON.stringify({ version: 1, originId: 'a', type: 'ball', matchId: 'demo', seq: -1, publishedAtMs: 1 }),
      ),
    ).toBeNull();
    const valid = parseRealtimeEnvelope(
      JSON.stringify({ version: 1, originId: 'a', type: 'ball', matchId: 'demo', seq: 7, publishedAtMs: 123 }),
    );
    expect(valid).toMatchObject({ type: 'ball', seq: 7 });
  });

  it('broadcasts balls, chat, and commentary across instances with zero self-echo duplicates', async () => {
    const clientA = new WebSocket(`${wsUrlA}&since=0`);
    const clientB = new WebSocket(`${wsUrlB}&since=0`);
    await Promise.all([
      waitForEvent(clientA, (m) => m.type === 'connected'),
      waitForEvent(clientB, (m) => m.type === 'connected'),
    ]);

    const gotBallA = waitForEvent<{ seq: number }>(clientA, (m) => m.type === 'ball' && m.seq === 1);
    const gotBallB = waitForEvent<{ seq: number }>(clientB, (m) => m.type === 'ball' && m.seq === 1);
    await simA.stepDelivery();
    expect((await gotBallA).seq).toBe(1);
    expect((await gotBallB).seq).toBe(1);

    // Self-echo MUST be ignored on publishing instance A; B must receive the remote event.
    expect(transportA.getMetrics().ignoredSelf).toBeGreaterThanOrEqual(1);
    expect(transportB.getMetrics().received).toBeGreaterThanOrEqual(1);

    // Chat posted on A appears on client connected to B.
    const gotChatB = waitForEvent<{ message: { text: string } }>(
      clientB,
      (m) => m.type === 'chat' && (m.message as { text?: string })?.text === 'Cross-instance cheer!',
    );
    const chatRes = await fetch(`${urlA}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'Cross-instance cheer!' }),
    });
    expect(chatRes.status).toBe(201);
    expect((await gotChatB).message.text).toBe('Cross-instance cheer!');

    // Commentary published on A appears on client connected to B.
    const gotCommB = waitForEvent<{ ballSeq: number; text: string }>(
      clientB,
      (m) => m.type === 'commentary' && m.ballSeq === 1,
    );
    hubA.publishCommentary({
      type: 'commentary',
      matchId,
      ballSeq: 1,
      text: 'Shared commentary across instances.',
      model: 'mock/g1',
      createdAt: new Date().toISOString(),
    });
    expect((await gotCommB).text).toBe('Shared commentary across instances.');

    clientA.close();
    clientB.close();
  });

  it('replays missed balls when disconnecting from A and reconnecting to B, and recovers duplicates/OOO', async () => {
    // Advance deliveries 2..4 on A without any client attached.
    await simA.stepDelivery(); // 2
    await simA.stepDelivery(); // 3
    await simA.stepDelivery(); // 4

    // Client previously at seq=1 reconnects to Backend B with since=1.
    const clientB = new WebSocket(`${wsUrlB}&since=1`);
    const receivedSeqs: number[] = [];
    const replayDone = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Replay timeout')), 5_000);
      clientB.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; seq?: number };
        if (msg.type === 'ball' && typeof msg.seq === 'number') {
          receivedSeqs.push(msg.seq);
          if (receivedSeqs.length === 4) {
            clearTimeout(timer);
            resolve();
          }
        }
      });
    });

    await waitForEvent(clientB, (m) => m.type === 'connected');
    await simA.stepDelivery(); // 5 (live during/after replay)
    await replayDone;
    expect(receivedSeqs).toStrictEqual([2, 3, 4, 5]);

    // Inject duplicate and out-of-order notifications directly onto Redis channel.
    await simA.stepDelivery(); // 6
    await simA.stepDelivery(); // 7
    const channel = transportA.channelName;
    await redisA.publish(channel, JSON.stringify({ version: 1, originId: 'dup-probe', type: 'ball', matchId, seq: 5, publishedAtMs: Date.now() }));
    await redisA.publish(channel, JSON.stringify({ version: 1, originId: 'dup-probe', type: 'ball', matchId, seq: 7, publishedAtMs: Date.now() }));

    await new Promise((r) => setTimeout(r, 400));
    expect(receivedSeqs).toStrictEqual([2, 3, 4, 5, 6, 7]);
    clientB.close();
  });

  it('enforces shared chat 5/10s rate limit and concurrent prediction uniqueness across A & B', async () => {
    const newFanEmail = `g1-rl-${runId}@example.com`;
    const signup = await fetch(`${urlA}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: newFanEmail, password: 'FanPassword123!', name: 'G1 RL Fan' }),
    });
    const rlToken = ((await signup.json()) as { token: string }).token;

    try {
      // 3 messages to A + 2 messages to B = 5 allowed; 6th sent to B MUST return 429!
      const statuses: number[] = [];
      for (const target of [urlA, urlA, urlA, urlB, urlB, urlB]) {
        const res = await fetch(`${target}/api/matches/${matchId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rlToken}` },
          body: JSON.stringify({ text: 'Rate limit test message' }),
        });
        statuses.push(res.status);
      }
      expect(statuses).toStrictEqual([201, 201, 201, 201, 201, 429]);

      // Concurrent identical prediction submission across A and B -> exactly 1 x 201, 1 x 409!
      const eligRes = await fetch(`${urlA}/api/matches/${matchId}/predictions/me`, {
        headers: { Authorization: `Bearer ${rlToken}` },
      });
      const eligBody = (await eligRes.json()) as {
        eligible: { cycleNumber: number; innings: number; over: number } | null;
      };
      expect(eligBody.eligible).not.toBeNull();
      const payload = JSON.stringify({
        innings: eligBody.eligible!.innings,
        over: eligBody.eligible!.over,
        bucket: '6-10',
        expectedCycleNumber: eligBody.eligible!.cycleNumber,
      });
      const [pA, pB] = await Promise.all([
        fetch(`${urlA}/api/matches/${matchId}/predictions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rlToken}` },
          body: payload,
        }),
        fetch(`${urlB}/api/matches/${matchId}/predictions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rlToken}` },
          body: payload,
        }),
      ]);
      expect([pA.status, pB.status].sort()).toStrictEqual([201, 409]);
    } finally {
      await db.prisma.chatMessage.deleteMany({ where: { user: { email: newFanEmail } } });
      await db.prisma.prediction.deleteMany({ where: { user: { email: newFanEmail } } });
      await db.prisma.user.deleteMany({ where: { email: newFanEmail } });
    }
  });

  it('transfers simulator lease cleanly when active owner shuts down (no seq reset/duplicates)', async () => {
    const failoverMatchId = `g1-fail-${runId}`;
    await ensureMatchInitialized(db.prisma, failoverMatchId, { title: 'Failover Test', maxOvers: 20 });
    const s1 = new SimulatorService(db.prisma, failoverMatchId, { enabled: false, maxAttempts: 3, maxPendingBacklog: 200 });
    const s2 = new SimulatorService(db.prisma, failoverMatchId, { enabled: false, maxAttempts: 3, maxPendingBacklog: 200 });
    await Promise.all([s1.recover(), s2.recover()]);

    const committedSeqs: number[] = [];
    const u1 = s1.onDeliveryCommitted((ev) => {
      committedSeqs.push(ev.seq);
    });
    const u2 = s2.onDeliveryCommitted((ev) => {
      committedSeqs.push(ev.seq);
    });

    const sched1 = new SimulatorScheduler(db.prisma, s1, {
      matchId: failoverMatchId,
      intervalMs: 200,
      leaseDurationMs: 2_000,
      leaseRenewIntervalMs: 600,
    });
    const sched2 = new SimulatorScheduler(db.prisma, s2, {
      matchId: failoverMatchId,
      intervalMs: 200,
      leaseDurationMs: 2_000,
      leaseRenewIntervalMs: 600,
    });

    sched1.start();
    await new Promise((r) => setTimeout(r, 700));
    sched2.start();
    await new Promise((r) => setTimeout(r, 700));
    const beforeStopCount = committedSeqs.length;
    expect(beforeStopCount).toBeGreaterThanOrEqual(2);

    // Stop sched1; sched2 must acquire lease and continue seq strictly monotonically.
    await sched1.stop();
    await new Promise((r) => setTimeout(r, 1_200));
    await sched2.stop();
    u1();
    u2();

    expect(committedSeqs.length).toBeGreaterThan(beforeStopCount);
    const sorted = [...committedSeqs].sort((a, b) => a - b);
    expect(new Set(sorted).size).toBe(sorted.length);
    for (let i = 1; i < sorted.length; i += 1) {
      expect(sorted[i]).toBe(sorted[i - 1]! + 1);
    }

    const cycles = await db.prisma.matchCycle.findMany({ where: { matchId: failoverMatchId }, select: { id: true } });
    const cycleIds = cycles.map((c) => c.id);
    if (cycleIds.length > 0) {
      await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.ballDelivery.deleteMany({ where: { matchId: failoverMatchId } });
      await db.prisma.match.updateMany({ where: { id: failoverMatchId }, data: { currentCycleId: null } });
      await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
    }
    await db.prisma.simulatorLease.deleteMany({ where: { matchId: failoverMatchId } });
    await db.prisma.match.deleteMany({ where: { id: failoverMatchId } });
  });

  it('prevents duplicate AI job claims and oversubscribed shared quotas across two instances', async () => {
    const budgetCfg = {
      provider: 'openrouter' as const,
      maxRequestsPerMinute: 10,
      maxRequestsPerDay: 100,
      maxTokensPerMinute: 10_000,
      maxTokensPerDay: 100_000,
      maxConcurrent: 1,
      interactiveReservedRpm: 0,
      interactiveReservedRpd: 0,
      interactiveReservedTpd: 0,
    };
    const b1 = new DurableAiBudgetManager(db.prisma, budgetCfg, { pruneIntervalMs: 0 });
    const b2 = new DurableAiBudgetManager(db.prisma, budgetCfg, { pruneIntervalMs: 0 });
    const [r1, r2] = await Promise.all([
      b1.tryAcquireAsync('moderation', 200, `${prefix}-quota`),
      b2.tryAcquireAsync('moderation', 200, `${prefix}-quota`),
    ]);
    expect([r1.allowed, r2.allowed].filter(Boolean)).toHaveLength(1);
    for (const r of [r1, r2]) {
      if (r.allowed && r.reservation.settle) {
        await r.reservation.settle({ outcome: 'SUCCEEDED', actualTokens: 150, statusCode: 200 });
      }
    }
    await db.prisma.aiUsageEvent.deleteMany({ where: { model: `${prefix}-quota` } });

    // Two concurrent workers claim commentary jobs -> SKIP LOCKED guarantees disjoint ownership.
    const ball = await db.prisma.ballDelivery.findFirstOrThrow({
      where: { matchId, seq: 1n },
      select: { id: true, seq: true },
    });
    await db.prisma.$transaction((tx) =>
      enqueueCommentaryJobInTx(
        tx,
        {
          matchId,
          ballDeliveryId: ball.id,
          seq: Number(ball.seq),
          cycleNumber: 1,
          inningsNumber: 1,
          overNumber: 1,
          ballInOver: 1,
          deliveryIndexInOver: 1,
          overNotation: '0.1',
          isLegal: true,
          battingTeamCode: 'IND',
          bowlingTeamCode: 'AUS',
          batter: 'Batter A',
          nonStriker: 'Batter B',
          bowler: 'Bowler X',
          battingRuns: 1,
          extraType: 'NONE',
          extraRuns: 0,
          totalRuns: 1,
          isBoundary: false,
          isWicket: false,
          wicketType: null,
          dismissedPlayer: null,
          scoreRunsAfter: 1,
          scoreWicketsAfter: 0,
          legalBallsAfter: 1,
          eventCode: '1',
          targetRuns: null,
        },
        { maxAttempts: 3, maxPendingBacklog: 200 },
      ),
    );
    const [c1, c2] = await Promise.all([
      claimPendingCommentaryJobs(db.prisma, { workerId: 'worker-A', batchSize: 5, leaseMs: 30_000, matchId }),
      claimPendingCommentaryJobs(db.prisma, { workerId: 'worker-B', batchSize: 5, leaseMs: 30_000, matchId }),
    ]);
    const claimedIds = [...c1, ...c2].map((j) => j.id);
    expect(new Set(claimedIds).size).toBe(claimedIds.length);
    const winningJob = [...c1, ...c2].find((j) => j.payload.matchId === matchId);
    expect(winningJob).toBeDefined();
    if (winningJob) {
      await completeCommentaryJobAndPersist(db.prisma, {
        job: winningJob,
        workerId: winningJob.workerId,
        text: 'Grounded test line.',
        model: 'mock/g1',
      });
    }
    const commCount = await db.prisma.aiCommentary.count({ where: { matchId, seq: 1n } });
    expect(commCount).toBe(1);
  });

  it('reports degraded /api/health/ready (503) and fails closed on rate limits when Redis is down', async () => {
    const downRedis = createRedisManager({
      enabled: true,
      url: 'redis://127.0.0.1:6399', // intentionally unused port
      keyPrefix: `${prefix}-down`,
      connectTimeoutMs: 500,
      reconnectMaxDelayMs: 500,
      rateLimitFailOpen: false,
    });
    const downApp = createApp({ prisma: db.prisma, env: BASE_ENV, redis: downRedis });
    const downServer = createServer(downApp);
    await new Promise<void>((r) => downServer.listen(0, '127.0.0.1', r));
    const downUrl = `http://127.0.0.1:${(downServer.address() as AddressInfo).port}`;

    try {
      // Official /api/health remains 200 {"status":"ok"}; readiness accurately reports 503 degraded.
      expect(await (await fetch(`${downUrl}/api/health`)).json()).toStrictEqual({ status: 'ok' });
      const readyRes = await fetch(`${downUrl}/api/health/ready`);
      expect(readyRes.status).toBe(503);
      expect(await readyRes.json()).toMatchObject({ status: 'degraded', redis: 'unavailable' });

      // Security-sensitive rate-limited endpoint MUST fail closed (503), never become unlimited.
      const chatRes = await fetch(`${downUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
        body: JSON.stringify({ text: 'Should fail closed' }),
      });
      expect(chatRes.status).toBe(503);

      // Raw email addresses must be SHA-256 hashed in Redis auth rate-limit keys.
      const hashed = hashRateLimitIdentity('fan@example.com');
      expect(hashed).toMatch(/^[a-f0-9]{32}$/);
      expect(hashed).not.toContain('@');
      expect(hashed).not.toContain('fan');

      // Production distributed mode must reject REDIS_RATE_LIMIT_FAIL_OPEN=true.
      expect(() =>
        parseEnv({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://u:p@127.0.0.1:5434/krikbuzz_prod',
          JWT_SECRET: 'x'.repeat(40),
          REDIS_ENABLED: 'true',
          REDIS_URL: 'redis://127.0.0.1:6379',
          REDIS_RATE_LIMIT_FAIL_OPEN: 'true',
        }),
      ).toThrow(/REDIS_RATE_LIMIT_FAIL_OPEN/);
    } finally {
      await new Promise<void>((r) => downServer.close(() => r()));
      await downRedis.close();
    }
  });
});
