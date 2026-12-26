import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { signAuthToken } from '../modules/auth/jwt.js';
import { DurableAiBudgetManager } from '../modules/ai/index.js';
import { hashPassword } from '../modules/auth/password.js';
import { upsertUserPushSubscription } from '../modules/push/push.repository.js';
import {
  DEMO_MATCH_2_ID,
  DEMO_MATCH_2_TITLE,
  DEMO_MATCH_ID,
  ensureMatchInitialized,
  SIMULATED_ENG_SA_TEAMS,
  SIMULATED_MATCH_PRESETS,
  SIMULATED_TEAMS,
  SimulatorService,
} from '../modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from '../modules/websocket/index.js';
import { getTestDatabaseUrl } from './test-db.js';

function createSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function connectWs(url: string): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('Multi-match (demo & demo-2) integration tests', () => {
  const runId = randomUUID().slice(0, 8);
  const matchA = `mm-a-${runId}`;
  const matchB = `mm-b-${runId}`;
  const jwtSecret = `test-mm-secret-${runId}-abcdefghijklmnopqrstuvwxyz`;
  const testEnv = {
    jwtSecret,
    jwtExpiresIn: '1h',
    jwtIssuer: 'krikbuzz-test',
    jwtAudience: 'krikbuzz-test-users',
    bcryptRounds: 4,
    trustProxy: false as const,
    authRateLimitWindowMs: 60_000,
    authRateLimitMaxIp: 100,
    authRateLimitMaxLoginAccount: 100,
    authMaxConcurrentBcrypt: 4,
    aiProvider: 'groq' as const,
    aiCommentaryEnabled: false,
    aiSummaryEnabled: false,
    pushEnabled: false,
  };

  let db: DatabaseHandle;
  let httpServer: Server;
  let apiBaseUrl = '';
  let wsBaseUrl = '';
  let wsHub: WebSocketHub;
  let wsServer: ReturnType<typeof attachWebSocketServer>;
  let simA: SimulatorService;
  let simB: SimulatorService;
  let fanUserId = '';
  let fanToken = '';
  let adminUserId = '';
  let adminToken = '';

  const wsConfig: WsConfig = {
    heartbeatIntervalMs: 30_000,
    reconcileIntervalMs: 250,
    maxConnections: 30,
    maxConcurrentUpgrades: 15,
    maxPayloadBytes: 2_048,
    maxBufferedBytes: 1_048_576,
    replayBatchSize: 10,
    maxReplayBufferEvents: 200,
    maxConcurrentReplays: 5,
    allowedOrigins: ['http://localhost:5173'],
    shutdownCloseTimeoutMs: 1_500,
    maxUrlLength: 1_024,
  };

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());

    // Verify concurrent idempotent initialization of two independent match presets.
    await Promise.all([
      ensureMatchInitialized(db.prisma, matchA, {
        title: 'IND vs AUS — Test',
        maxOvers: 2,
        teams: [SIMULATED_TEAMS[0]!, SIMULATED_TEAMS[1]!],
      }),
      ensureMatchInitialized(db.prisma, matchB, {
        title: DEMO_MATCH_2_TITLE,
        maxOvers: 2,
        teams: [SIMULATED_ENG_SA_TEAMS[0]!, SIMULATED_ENG_SA_TEAMS[1]!],
      }),
      ensureMatchInitialized(db.prisma, matchB, {
        title: DEMO_MATCH_2_TITLE,
        maxOvers: 2,
        teams: [SIMULATED_ENG_SA_TEAMS[0]!, SIMULATED_ENG_SA_TEAMS[1]!],
      }),
    ]);

    simA = new SimulatorService(
      db.prisma,
      matchA,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 50 },
      { enabled: false, maxAttempts: 3 },
      { enabled: true, maxAttempts: 3, expiryMs: 60_000 },
    );
    simB = new SimulatorService(
      db.prisma,
      matchB,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 50 },
      { enabled: false, maxAttempts: 3 },
      { enabled: true, maxAttempts: 3, expiryMs: 60_000 },
    );

    await simA.recover();
    await simB.recover();

    const pwHash = await hashPassword('StrongPass!123', 4);
    const fanUser = await db.prisma.user.create({
      data: {
        name: 'MultiMatch Fan',
        email: `mm-fan-${runId}@example.com`,
        passwordHash: pwHash,
        role: 'FAN',
      },
    });
    const adminUser = await db.prisma.user.create({
      data: {
        name: 'MultiMatch Admin',
        email: `mm-admin-${runId}@example.com`,
        passwordHash: pwHash,
        role: 'ADMIN',
      },
    });
    fanUserId = fanUser.id;
    adminUserId = adminUser.id;
    const jwtCfg = {
      secret: jwtSecret,
      expiresIn: '1h',
      issuer: 'krikbuzz-test',
      audience: 'krikbuzz-test-users',
    };
    fanToken = signAuthToken(fanUser.id, jwtCfg);
    adminToken = signAuthToken(adminUser.id, jwtCfg);

    const wsData = createPrismaWsDataAccess(db.prisma);
    wsHub = new WebSocketHub(wsData, wsConfig);
    await wsHub.attachSimulator(matchA, simA);
    await wsHub.attachSimulator(matchB, simB);
    wsHub.start();

    const app = createApp({
      prisma: db.prisma,
      env: testEnv,
      simulatorServices: { [matchA]: simA, [matchB]: simB },
      onChatMessageCommitted: (evt) => wsHub.publishChatMessage(evt),
      chatModerator: {
        moderate: async () => ({
          allowed: true,
          category: 'SAFE',
        }),
        activeCount: () => 0,
      },
    });
    httpServer = createServer(app);
    wsServer = attachWebSocketServer(httpServer, wsHub, wsData, wsConfig);

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as AddressInfo;
    apiBaseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (wsServer) await wsServer.close();
    if (httpServer) await new Promise<void>((r) => httpServer.close(() => r()));
    if (db) {
      const matchIds = [matchA, matchB];
      await db.prisma.pushNotificationJob.deleteMany({ where: { matchId: { in: matchIds } } });
      await db.prisma.pushSubscription.deleteMany({
        where: { userId: { in: [fanUserId, adminUserId].filter(Boolean) } },
      });
      await db.prisma.aiJob.deleteMany({
        where: {
          OR: [
            { payload: { path: ['matchId'], equals: matchA } },
            { payload: { path: ['matchId'], equals: matchB } },
          ],
        },
      });
      await db.prisma.chatMessage.deleteMany({ where: { matchId: { in: matchIds } } });
      await db.prisma.prediction.deleteMany({ where: { matchId: { in: matchIds } } });
      await db.prisma.ballDelivery.deleteMany({ where: { matchId: { in: matchIds } } });
      const cycles = await db.prisma.matchCycle.findMany({
        where: { matchId: { in: matchIds } },
        select: { id: true },
      });
      const cycleIds = cycles.map((c) => c.id);
      if (cycleIds.length > 0) {
        await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
        await db.prisma.match.updateMany({
          where: { id: { in: matchIds } },
          data: { currentCycleId: null },
        });
        await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
        await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
      }
      await db.prisma.simulatorLease.deleteMany({ where: { matchId: { in: matchIds } } });
      await db.prisma.match.deleteMany({ where: { id: { in: matchIds } } });
      await db.prisma.user.deleteMany({
        where: { id: { in: [fanUserId, adminUserId].filter(Boolean) } },
      });
      await db.disconnect();
    }
  });

  it('seeds demo-2 preset with distinct fictional ENG & SA rosters and idempotent init', async () => {
    const presetA = SIMULATED_MATCH_PRESETS[DEMO_MATCH_ID]!;
    const presetB = SIMULATED_MATCH_PRESETS[DEMO_MATCH_2_ID]!;
    expect(presetA.teams.map((t) => t.code)).toEqual(['IND', 'AUS']);
    expect(presetB.teams.map((t) => t.code)).toEqual(['ENG', 'SA']);

    const namesA = new Set(presetA.teams.flatMap((t) => t.players.map((p) => p.name)));
    const namesB = new Set(presetB.teams.flatMap((t) => t.players.map((p) => p.name)));
    for (const name of namesB) {
      expect(namesA.has(name)).toBe(false);
    }

    const r1 = await ensureMatchInitialized(db.prisma, DEMO_MATCH_2_ID);
    const r2 = await ensureMatchInitialized(db.prisma, DEMO_MATCH_2_ID);
    expect(r1.matchId).toBe(DEMO_MATCH_2_ID);
    expect(r2.createdInitialCycle).toBe(false);

    const res = await fetch(`${apiBaseUrl}/api/matches`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      matches: Array<{ id: string; isSimulated: boolean; teamA: { code: string }; teamB: { code: string } }>;
    };
    const foundA = body.matches.find((m) => m.id === matchA);
    const foundB = body.matches.find((m) => m.id === matchB);
    expect(foundA?.isSimulated).toBe(true);
    expect(foundB?.isSimulated).toBe(true);
    expect(foundA?.teamA.code).toBe('IND');
    expect(foundA?.teamB.code).toBe('AUS');
    expect(foundB?.teamA.code).toBe('ENG');
    expect(foundB?.teamB.code).toBe('SA');
  });

  it('maintains independent sequences, scorecards, analytics, and WS isolation', async () => {
    const clientA = await connectWs(`${wsBaseUrl}/ws?matchId=${matchA}&since=0`);
    const clientB = await connectWs(`${wsBaseUrl}/ws?matchId=${matchB}&since=0`);

    try {
      const randA = createSeededRandom(11);
      const randB = createSeededRandom(29);
      const stepA1 = await simA.stepDelivery({ random: randA });
      const stepA2 = await simA.stepDelivery({ random: randA });
      const stepB1 = await simB.stepDelivery({ random: randB });

      expect(stepA1.event.seq).toBe(1);
      expect(stepA2.event.seq).toBe(2);
      expect(stepB1.event.seq).toBe(1);

      await waitFor(
        () =>
          clientA.messages.filter((m) => m.type === 'ball').length >= 2 &&
          clientB.messages.filter((m) => m.type === 'ball').length >= 1,
      );

      const ballsA = clientA.messages.filter((m) => m.type === 'ball');
      const ballsB = clientB.messages.filter((m) => m.type === 'ball');
      expect(ballsA.every((m) => m.matchId === matchA)).toBe(true);
      expect(ballsB.every((m) => m.matchId === matchB)).toBe(true);

      // Reconnect replay isolation
      const replayB = await connectWs(`${wsBaseUrl}/ws?matchId=${matchB}&since=0`);
      await waitFor(() => replayB.messages.filter((m) => m.type === 'ball').length >= 1);
      expect(replayB.messages.filter((m) => m.type === 'ball').every((m) => m.matchId === matchB)).toBe(true);
      expect(replayB.messages.filter((m) => m.type === 'ball').map((m) => m.seq)).toEqual([1]);
      replayB.ws.close();

      // Scorecard & analytics isolation
      const [scA, scB, anA, anB] = await Promise.all([
        fetch(`${apiBaseUrl}/api/matches/${matchA}/scorecard`).then((r) => r.json() as Promise<{ innings: Array<{ battingTeam: { code: string } }> }>),
        fetch(`${apiBaseUrl}/api/matches/${matchB}/scorecard`).then((r) => r.json() as Promise<{ innings: Array<{ battingTeam: { code: string } }> }>),
        fetch(`${apiBaseUrl}/api/matches/${matchA}/analytics`).then((r) => r.json() as Promise<{ matchId: string; totalLegalBalls?: number; innings: Array<{ summary: { legalBalls: number } }> }>),
        fetch(`${apiBaseUrl}/api/matches/${matchB}/analytics`).then((r) => r.json() as Promise<{ matchId: string; totalLegalBalls?: number; innings: Array<{ summary: { legalBalls: number } }> }>),
      ]);
      expect(scA.innings[0]?.battingTeam.code).toBe('IND');
      expect(scB.innings[0]?.battingTeam.code).toBe('ENG');
      expect(anA.matchId).toBe(matchA);
      expect(anB.matchId).toBe(matchB);

      // Admin manual step endpoint routes cleanly to each match's service
      const adminStepB = await fetch(`${apiBaseUrl}/api/matches/${matchB}/simulate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ action: 'step' }),
      });
      expect(adminStepB.status).toBe(200);
      const adminStepBody = (await adminStepB.json()) as { ball: { seq: number; cycleNumber: number } };
      expect(adminStepBody.ball.seq).toBe(2);
    } finally {
      clientA.ws.close();
      clientB.ws.close();
    }
  });

  it('isolates predictions, leaderboard, fan chat, push targets, and disables bg AI on secondary match', async () => {
    // Predictions isolated by match
    const predA = await fetch(`${apiBaseUrl}/api/matches/${matchA}/predictions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '6-10' }),
    });
    expect(predA.status).toBe(201);

    const myPredsA = (await fetch(`${apiBaseUrl}/api/matches/${matchA}/predictions/me`, {
      headers: { authorization: `Bearer ${fanToken}` },
    }).then((r) => r.json())) as { predictions: Array<{ matchId?: string; over: number }> };
    const myPredsB = (await fetch(`${apiBaseUrl}/api/matches/${matchB}/predictions/me`, {
      headers: { authorization: `Bearer ${fanToken}` },
    }).then((r) => r.json())) as { predictions: Array<{ matchId?: string; over: number }> };
    expect(myPredsA.predictions).toHaveLength(1);
    expect(myPredsB.predictions).toHaveLength(0);

    // Chat isolated by match
    const postChatB = await fetch(`${apiBaseUrl}/api/matches/${matchB}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'Come on England and South Africa!' }),
    });
    expect(postChatB.status).toBe(201);

    const chatA = (await fetch(`${apiBaseUrl}/api/matches/${matchA}/chat`).then((r) => r.json())) as {
      messages: Array<{ text: string }>;
    };
    const chatB = (await fetch(`${apiBaseUrl}/api/matches/${matchB}/chat`).then((r) => r.json())) as {
      messages: Array<{ text: string }>;
    };
    expect(chatA.messages).toHaveLength(0);
    expect(chatB.messages).toHaveLength(1);
    expect(chatB.messages[0]?.text).toContain('England');

    // No background AI commentary/summary jobs enqueued on secondary match when disabled
    const aiJobsB = await db.prisma.aiJob.count({
      where: { payload: { path: ['matchId'], equals: matchB } },
    });
    expect(aiJobsB).toBe(0);

    // Push subscription targeting respects match preferences independently
    const subA = await upsertUserPushSubscription(db.prisma, fanUserId, {
      endpoint: `https://fcm.googleapis.com/fcm/send/mm-test-${runId}`,
      keys: {
        p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
      matchIds: [matchB],
    });
    expect(subA.preferences.some((p) => p.matchId === matchB && p.enabled)).toBe(true);
    expect(subA.preferences.some((p) => p.matchId === matchA && p.enabled)).toBe(false);

    // Shared DurableAiBudgetManager enforces a single global concurrency pool across matches
    const budget = new DurableAiBudgetManager(
      db.prisma,
      {
        provider: 'groq',
        maxRequestsPerMinute: 10,
        maxRequestsPerDay: 100,
        maxTokensPerMinute: 10_000,
        maxTokensPerDay: 100_000,
        maxConcurrent: 1,
        interactiveReservedRpm: 1,
        interactiveReservedRpd: 1,
        interactiveReservedTpm: 100,
        interactiveReservedTpd: 100,
        interactiveReservedConcurrent: 1,
      },
      { pruneIntervalMs: 0 },
    );
    const mockModelName = `mock-mm-${runId}`;
    try {
      const first = await budget.tryAcquireAsync('ask', 50, mockModelName);
      const second = await budget.tryAcquireAsync('ask', 50, mockModelName);
      expect(first.allowed).toBe(true);
      expect(second.allowed).toBe(false);
      if (first.allowed && first.reservation.settle) {
        await first.reservation.settle({ outcome: 'SUCCEEDED', actualTokens: 40 });
      }
    } finally {
      budget.close();
      await db.prisma.aiUsageEvent.deleteMany({ where: { model: mockModelName } });
    }
  });
});
