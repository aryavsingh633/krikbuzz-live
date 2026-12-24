/**
 * Official Phase 12.1 (G1) Two-Instance Redis Pub/Sub Benchmark.
 * - Spins up TWO independent backend HTTP/WS instances (Instance A + Instance B) sharing
 *   `krikbuzz_test` PostgreSQL + `krikbuzz-redis` (127.0.0.1:6379, isolated namespace).
 * - Connects 25 WS clients to Instance A + 25 WS clients to Instance B (50 total).
 * - Runs 60 committed deliveries at normal 2,000ms cadence with concurrent predictions
 *   (submitted across A & B), moderated chat (posted on A, verified on B), Ask, and commentary.
 *
 * Run: npm --workspace=backend exec tsx scripts/bench-g1-redis.ts
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createDatabase } from '../src/db/prisma.js';
import { createAiClient, DurableAiBudgetManager } from '../src/modules/ai/index.js';
import { createAskIntentClassifier } from '../src/modules/ask/index.js';
import { createChatModerator } from '../src/modules/chat/index.js';
import {
  AiCommentaryWorker,
  createCommentaryService,
  type CommentaryJobPayload,
} from '../src/modules/commentary/index.js';
import { createRedisManager, RedisEventTransport } from '../src/modules/redis/index.js';
import {
  ensureMatchInitialized,
  SimulatorScheduler,
  SimulatorService,
} from '../src/modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from '../src/modules/websocket/index.js';
import { getTestDatabaseUrl } from '../src/__tests__/test-db.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

async function main() {
  const TARGET_DELIVERIES = 60;
  const CLIENTS_PER_INSTANCE = 25;
  const TOTAL_CLIENTS = CLIENTS_PER_INSTANCE * 2;
  const runId = randomUUID().slice(0, 8);
  const matchId = `bench-g1-${runId}`;
  const prefix = `krikbuzz:bench-g1-${runId}`;
  const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

  const db = createDatabase(getTestDatabaseUrl());
  await ensureMatchInitialized(db.prisma, matchId, { title: 'G1 Two-Instance Benchmark' });
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });

  const redisCfg = {
    enabled: true,
    url: redisUrl,
    keyPrefix: prefix,
    connectTimeoutMs: 5_000,
    reconnectMaxDelayMs: 2_000,
    rateLimitFailOpen: false,
  };
  const redisA = createRedisManager(redisCfg);
  const redisB = createRedisManager(redisCfg);
  await Promise.all([redisA.connect(), redisB.connect()]);

  const transportA = new RedisEventTransport(redisA);
  const transportB = new RedisEventTransport(redisB);
  const wsConfig: WsConfig = {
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

  const da = createPrismaWsDataAccess(db.prisma);
  const hubA = new WebSocketHub(da, wsConfig, transportA);
  const hubB = new WebSocketHub(da, wsConfig, transportB);

  const simA = new SimulatorService(db.prisma, matchId, { enabled: true, maxAttempts: 3, maxPendingBacklog: 200 });
  const simB = new SimulatorService(db.prisma, matchId, { enabled: true, maxAttempts: 3, maxPendingBacklog: 200 });
  await Promise.all([simA.recover(), simB.recover()]);

  const mockFetch: typeof fetch = async (_url, init) => {
    await new Promise((r) => setTimeout(r, 800));
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ content?: string }>;
      response_format?: { json_schema?: { name?: string } };
    };
    const schemaName = body.response_format?.json_schema?.name ?? '';
    const userText = body.messages?.[1]?.content ?? '';
    if (schemaName === 'chat_moderation_decision') {
      return new Response(
        JSON.stringify({
          model: 'mock/g1',
          usage: { total_tokens: 150 },
          choices: [{ message: { content: '{"allowed":true,"category":"SAFE"}' } }],
        }),
        { status: 200 },
      );
    }
    if (schemaName === 'ask_match_intent') {
      return new Response(
        JSON.stringify({
          model: 'mock/g1',
          usage: { total_tokens: 180 },
          choices: [{ message: { content: '{"intent":"CURRENT_SCORE","playerName":null,"inningsNumber":null}' } }],
        }),
        { status: 200 },
      );
    }
    const jsonMatch = /<deliveries>([\s\S]*)<\/deliveries>/.exec(userText);
    const list = jsonMatch ? (JSON.parse(jsonMatch[1]!) as Array<Partial<CommentaryJobPayload> & { scoreAfter?: string }>) : [];
    const commentaries = list.map((d) => ({
      seq: d.seq,
      text: d.isWicket
        ? `Wicket! ${d.dismissedPlayer ?? d.batter} is out off ${d.bowler}, score ${d.scoreAfter}.`
        : `${d.batter} takes ${d.battingRuns} off ${d.bowler}, score ${d.scoreAfter}.`,
    }));
    return new Response(
      JSON.stringify({
        model: 'mock/g1',
        usage: { total_tokens: 200 + list.length * 50 },
        choices: [{ message: { content: JSON.stringify({ commentaries }) } }],
      }),
      { status: 200 },
    );
  };

  const sharedClient = createAiClient(
    { provider: 'groq', apiKey: 'mock-key', baseUrl: 'https://api.groq.com/openai/v1' },
    mockFetch,
  );
  const budgetCfg = {
    provider: 'groq' as const,
    maxRequestsPerMinute: 25,
    maxRequestsPerDay: 900,
    maxTokensPerMinute: 7_000,
    maxTokensPerDay: 180_000,
    maxConcurrent: 2,
    interactiveReservedRpm: 10,
    interactiveReservedRpd: 300,
    interactiveReservedTpd: 40_000,
  };
  const budgetA = new DurableAiBudgetManager(db.prisma, budgetCfg, { pruneIntervalMs: 0 });
  const budgetB = new DurableAiBudgetManager(db.prisma, budgetCfg, { pruneIntervalMs: 0 });

  const commWorkerA = new AiCommentaryWorker(
    db.prisma,
    createCommentaryService({ client: sharedClient, model: 'openai/gpt-oss-20b', timeoutMs: 10_000, budget: budgetA }),
    { enabled: true, hasCredentialsAndModel: true, batchSize: 5, batchWaitMs: 2_500, maxConcurrent: 1, leaseMs: 30_000 },
    (ev) => hubA.publishCommentary(ev),
  );

  const env = {
    jwtSecret: 'bench-g1-jwt-secret-key-at-least-32-bytes-long-ok',
    jwtExpiresIn: '1h',
    jwtIssuer: 'krikbuzz-live',
    jwtAudience: 'krikbuzz-live-api',
    bcryptRounds: 4,
    trustProxy: false,
    authRateLimitWindowMs: 60_000,
    authRateLimitMaxIp: 500,
    authRateLimitMaxLoginAccount: 500,
    authMaxConcurrentBcrypt: 50,
    aiProvider: 'groq' as const,
    groqApiKey: 'mock-key',
    groqBaseUrl: 'https://api.groq.com/openai/v1',
    groqModerationModel: 'openai/gpt-oss-20b',
    groqCommentaryModel: 'openai/gpt-oss-20b',
    groqAskModel: 'openai/gpt-oss-20b',
  };

  const makeApp = (hub: WebSocketHub, sim: SimulatorService, budget: DurableAiBudgetManager) =>
    createApp({
      prisma: db.prisma,
      env,
      redis: hub === hubA ? redisA : redisB,
      aiBudget: budget,
      chatModerator: createChatModerator({
        client: sharedClient,
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        timeoutMs: 10_000,
        maxConcurrent: 2,
        budget,
      }),
      askIntentClassifier: createAskIntentClassifier({
        client: sharedClient,
        model: 'openai/gpt-oss-20b',
        timeoutMs: 10_000,
        budget,
      }),
      onChatMessageCommitted: (ev) => hub.publishChatMessage(ev),
      demoSimulatorService: sim,
    });

  const serverA = createServer(makeApp(hubA, simA, budgetA));
  const serverB = createServer(makeApp(hubB, simB, budgetB));
  await hubA.attachSimulator(matchId, simA);
  await hubB.ensureCoordinator(matchId);
  await Promise.all([hubA.startTransport(), hubB.startTransport()]);
  hubA.start();
  hubB.start();
  const wsServerA = attachWebSocketServer(serverA, hubA, da, wsConfig);
  const wsServerB = attachWebSocketServer(serverB, hubB, da, wsConfig);

  await Promise.all([
    new Promise<void>((r) => serverA.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => serverB.listen(0, '127.0.0.1', r)),
  ]);
  const portA = (serverA.address() as AddressInfo).port;
  const portB = (serverB.address() as AddressInfo).port;
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;

  const commitTsBySeq = new Map<number, number>();
  const commitTimes: number[] = [];
  const unsub = simA.onDeliveryCommitted((ev) => {
    const ts = Date.now();
    commitTsBySeq.set(ev.seq, ts);
    commitTimes.push(ts);
  });

  const latA: number[] = [];
  const latB: number[] = [];
  let totalMsgs = 0;
  let dupes = 0;
  let ooo = 0;
  const chatIdsB = new Set<string>();
  const commSeqsB = new Set<number>();

  const clients: WebSocket[] = [];
  const seen: Array<Set<number>> = Array.from({ length: TOTAL_CLIENTS }, () => new Set());
  const lastSeq = new Array<number>(TOTAL_CLIENTS).fill(0);

  const openClient = (idx: number, port: number, bucket: number[], isB: boolean) =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=0`);
      clients.push(ws);
      ws.on('message', (raw) => {
        const recvAt = Date.now();
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'ball') {
          const seq = msg.seq as number;
          if (seq > TARGET_DELIVERIES) return;
          if (seen[idx]!.has(seq)) {
            dupes += 1;
            return;
          }
          if (seq !== lastSeq[idx]! + 1) ooo += 1;
          seen[idx]!.add(seq);
          lastSeq[idx] = seq;
          totalMsgs += 1;
          const cTs = commitTsBySeq.get(seq);
          if (cTs !== undefined) bucket.push(Math.max(0, recvAt - cTs));
        } else if (isB && msg.type === 'chat') {
          const cm = msg.message as { id?: string } | undefined;
          if (cm?.id) chatIdsB.add(cm.id);
        } else if (isB && msg.type === 'commentary') {
          if (typeof msg.ballSeq === 'number') commSeqsB.add(msg.ballSeq);
        }
      });
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

  await Promise.all([
    ...Array.from({ length: CLIENTS_PER_INSTANCE }, (_, i) => openClient(i, portA, latA, false)),
    ...Array.from({ length: CLIENTS_PER_INSTANCE }, (_, i) =>
      openClient(CLIENTS_PER_INSTANCE + i, portB, latB, true),
    ),
  ]);

  const cpuStart = process.cpuUsage();
  const rssStartMb = process.memoryUsage().rss / (1024 * 1024);
  const schedA = new SimulatorScheduler(db.prisma, simA, {
    matchId,
    intervalMs: 2_000,
    leaseDurationMs: 10_000,
    leaseRenewIntervalMs: 3_000,
  });
  schedA.start();
  commWorkerA.start();

  // Sign up 2 fans (one on A, one on B) and test cross-instance predictions, chat & Ask!
  const fans: Array<{ id: string; token: string }> = [];
  for (let i = 0; i < 2; i += 1) {
    const r = await fetch(`${i === 0 ? urlA : urlB}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `bench-g1-${runId}-${i}@example.com`, password: 'Password123!', name: `G1 Fan ${i}` }),
    });
    const b = (await r.json()) as { token: string; user: { id: string } };
    fans.push({ id: b.user.id, token: b.token });
  }

  let pred201 = 0;
  let chat201 = 0;
  let ask200 = 0;
  const predIds: string[] = [];
  const bgTask = (async () => {
    while (commitTsBySeq.size < 6) await new Promise((r) => setTimeout(r, 200));
    for (let i = 0; i < fans.length; i += 1) {
      const targetUrl = i === 0 ? urlA : urlB;
      const elig = (await (
        await fetch(`${targetUrl}/api/matches/${matchId}/predictions/me`, {
          headers: { Authorization: `Bearer ${fans[i]!.token}` },
        })
      ).json()) as { eligible: { cycleNumber: number; innings: number; over: number } | null };
      if (!elig.eligible) continue;
      const pr = await fetch(`${targetUrl}/api/matches/${matchId}/predictions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fans[i]!.token}` },
        body: JSON.stringify({
          innings: elig.eligible.innings,
          over: elig.eligible.over,
          bucket: i === 0 ? '6-10' : '11+',
          expectedCycleNumber: elig.eligible.cycleNumber,
        }),
      });
      if (pr.status === 201) {
        const pb = (await pr.json()) as { prediction: { id: string } };
        pred201 += 1;
        predIds.push(pb.prediction.id);
      }
    }
    for (let i = 0; i < 2; i += 1) {
      const [cr, ar] = await Promise.all([
        fetch(`${urlA}/api/matches/${matchId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fans[i]!.token}` },
          body: JSON.stringify({ text: `G1 cross-instance chat #${i + 1}` }),
        }),
        fetch(`${i === 0 ? urlA : urlB}/api/matches/${matchId}/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: 'What is the current score?' }),
        }),
      ]);
      if (cr.status === 201) chat201 += 1;
      if (ar.status === 200) ask200 += 1;
      await new Promise((r) => setTimeout(r, 3_500));
    }
  })();

  const start = Date.now();
  while (Date.now() - start < 160_000) {
    if (seen.every((s) => s.size >= TARGET_DELIVERIES)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  await bgTask;
  await new Promise((r) => setTimeout(r, 1_500));

  const settled = await db.prisma.prediction.count({ where: { id: { in: predIds }, status: 'SETTLED' } });
  const cpuDiff = process.cpuUsage(cpuStart);
  const rssEndMb = process.memoryUsage().rss / (1024 * 1024);

  await schedA.stop();
  await commWorkerA.stop();
  unsub();
  for (const ws of clients) ws.close();
  await Promise.all([wsServerA.close(), wsServerB.close()]);
  await Promise.all([
    new Promise<void>((r) => serverA.close(() => r())),
    new Promise<void>((r) => serverB.close(() => r())),
  ]);
  await Promise.all([redisA.close(), redisB.close()]);

  const all = [...latA, ...latB].sort((a, b) => a - b);
  const sA = [...latA].sort((a, b) => a - b);
  const sB = [...latB].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < Math.min(TARGET_DELIVERIES, commitTimes.length); i += 1) {
    gaps.push(commitTimes[i]! - commitTimes[i - 1]!);
  }

  console.log(
    JSON.stringify(
      {
        matchId,
        instances: 2,
        clientsPerInstance: CLIENTS_PER_INSTANCE,
        totalClients: TOTAL_CLIENTS,
        expectedMsgs: TOTAL_CLIENTS * TARGET_DELIVERIES,
        receivedMsgs: totalMsgs,
        missingMsgs: TOTAL_CLIENTS * TARGET_DELIVERIES - totalMsgs,
        duplicates: dupes,
        outOfOrder: ooo,
        instanceALatencyMs: { mean: Number((latA.reduce((a, b) => a + b, 0) / Math.max(1, latA.length)).toFixed(2)), p95: percentile(sA, 95), max: sA[sA.length - 1] ?? 0 },
        instanceBLatencyMs: { mean: Number((latB.reduce((a, b) => a + b, 0) / Math.max(1, latB.length)).toFixed(2)), p95: percentile(sB, 95), max: sB[sB.length - 1] ?? 0 },
        overallLatencyMs: {
          min: all[0] ?? 0,
          mean: Number((all.reduce((a, b) => a + b, 0) / Math.max(1, all.length)).toFixed(2)),
          p50: percentile(all, 50),
          p95: percentile(all, 95),
          p99: percentile(all, 99),
          max: all[all.length - 1] ?? 0,
          over1000ms: all.filter((x) => x > 1_000).length,
        },
        simulatorCadenceMs: {
          samples: gaps.length,
          min: Math.min(...gaps),
          avg: Number((gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length)).toFixed(1)),
          max: Math.max(...gaps),
          over3000ms: gaps.filter((g) => g > 3_000).length,
        },
        redisTransportA: transportA.getMetrics(),
        redisTransportB: transportB.getMetrics(),
        crossInstanceVerified: {
          chatSentOnA: chat201,
          chatReceivedOnB: chatIdsB.size,
          commentaryReceivedOnB: commSeqsB.size,
          askOk: ask200,
          predictionsCreated: pred201,
          predictionsSettled: settled,
        },
        cpuMs: { user: Number((cpuDiff.user / 1000).toFixed(1)), system: Number((cpuDiff.system / 1000).toFixed(1)) },
        memoryRssMb: { start: Number(rssStartMb.toFixed(2)), end: Number(rssEndMb.toFixed(2)) },
      },
      null,
      2,
    ),
  );

  // Cleanup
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
  await db.prisma.user.deleteMany({ where: { id: { in: fans.map((f) => f.id) } } });
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });
  budgetA.close();
  budgetB.close();
  await db.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
