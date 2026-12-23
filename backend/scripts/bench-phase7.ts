/**
 * Reusable Phase 7 combined performance & concurrency benchmark (mocked OpenRouter transport).
 *
 * Uses the REAL `createChatModerator` + `createOpenRouterClient` pipeline so concurrency cap
 * enforcement (`AI_MODERATION_MAX_CONCURRENT=8`), global rolling budget, permit release, and
 * timeout handling are exercised alongside the 2s simulator, active predictions, and 50 WS clients.
 *
 * Run against dedicated local test DB (`krikbuzz_test`):
 *   npm --workspace=backend exec tsx scripts/bench-phase7.ts
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createDatabase } from '../src/db/prisma.js';
import { createOpenRouterClient } from '../src/modules/ai/index.js';
import {
  createChatModerator,
  createChatRateLimiter,
} from '../src/modules/chat/index.js';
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
  const CLIENT_COUNT = 50;
  const SIM_INTERVAL_MS = 2_000;
  const MOD_DELAY_MS = 1_200;
  const MAX_CONCURRENT_MOD = 8;

  const matchId = `bench-p7a-${randomUUID().slice(0, 8)}`;
  const db = createDatabase(getTestDatabaseUrl());
  await ensureMatchInitialized(db.prisma, matchId, { title: 'Phase 7 Audit Benchmark' });

  const simService = new SimulatorService(db.prisma, matchId);
  await simService.recover();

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

  const wsDataAccess = createPrismaWsDataAccess(db.prisma);
  const wsHub = new WebSocketHub(wsDataAccess, wsConfig);

  let inFlightTransport = 0;
  let peakTransportConcurrency = 0;
  let transportCalls = 0;
  const chatCommitTs = new Map<string, number>();

  // Delayed mocked OpenRouter HTTP transport wired through the REAL client + moderator guard.
  const delayedMockFetch: typeof fetch = async (_url, init) => {
    inFlightTransport += 1;
    peakTransportConcurrency = Math.max(peakTransportConcurrency, inFlightTransport);
    transportCalls += 1;
    try {
      await new Promise((r) => setTimeout(r, MOD_DELAY_MS));
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ content?: string }>;
      };
      const userContent = payload.messages?.[1]?.content ?? '';
      const isAbusive = userContent.includes('__ABUSE__');
      const decision = isAbusive
        ? { allowed: false, category: 'HARASSMENT' }
        : { allowed: true, category: 'SAFE' };
      return new Response(
        JSON.stringify({
          model: 'mock/audit-mod',
          choices: [{ message: { content: JSON.stringify(decision) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    } finally {
      inFlightTransport -= 1;
    }
  };

  const realModerator = createChatModerator({
    client: createOpenRouterClient(
      { apiKey: 'mock-not-a-real-key', baseUrl: 'https://openrouter.ai/api/v1' },
      delayedMockFetch,
    ),
    model: 'mock/audit-mod',
    timeoutMs: 5_000,
    maxConcurrent: MAX_CONCURRENT_MOD,
    maxRequestsPerMinute: 120,
  });

  const chatPostRateLimiter = createChatRateLimiter();
  const app = createApp({
    prisma: db.prisma,
    env: {
      jwtSecret: 'phase7-audit-benchmark-secret-key-at-least-32-bytes',
      jwtExpiresIn: '1h',
      jwtIssuer: 'krikbuzz-live-bench',
      jwtAudience: 'krikbuzz-live-api-bench',
      bcryptRounds: 4,
      trustProxy: false,
      authRateLimitWindowMs: 60_000,
      authRateLimitMaxIp: 500,
      authRateLimitMaxLoginAccount: 500,
      authMaxConcurrentBcrypt: 50,
    },
    chatPostRateLimiter,
    chatModerator: realModerator,
    onChatMessageCommitted: (event) => {
      chatCommitTs.set(event.message.id, Date.now());
      wsHub.broadcastChatMessage(event);
    },
    demoSimulatorService: simService,
  });

  const server = createServer(app);
  await wsHub.attachSimulator(matchId, simService);
  wsHub.start();
  const wsServer = attachWebSocketServer(server, wsHub, wsDataAccess, wsConfig);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=0`;

  // 12 benchmark fans to burst past AI_MODERATION_MAX_CONCURRENT=8 while staying under per-user 5/10s.
  const fans: Array<{ id: string; token: string }> = [];
  for (let i = 0; i < 12; i += 1) {
    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `bench7a-${matchId}-${i}@example.com`,
        password: 'Password123!',
        name: `Audit Fan ${i + 1}`,
      }),
    });
    const body = (await res.json()) as { token: string; user: { id: string } };
    fans.push({ id: body.user.id, token: body.token });
  }

  const commitTsBySeq = new Map<number, number>();
  const commitOrderTimes: number[] = [];
  let leaderboardEvents = 0;
  const unsubSim = simService.onDeliveryCommitted((ev) => {
    const ts = Date.now();
    commitTsBySeq.set(ev.seq, ts);
    commitOrderTimes.push(ts);
  });

  const ballLatencies: number[] = [];
  const chatLatencies: number[] = [];
  let totalBallMsgs = 0;
  let duplicates = 0;
  let outOfOrder = 0;
  let totalChatMsgs = 0;
  const seenByClient = Array.from({ length: CLIENT_COUNT }, () => new Set<number>());
  const lastSeqByClient = new Array<number>(CLIENT_COUNT).fill(0);
  const chatSeenByClient = Array.from({ length: CLIENT_COUNT }, () => new Set<string>());

  const clients: WebSocket[] = [];
  await Promise.all(
    Array.from({ length: CLIENT_COUNT }, (_, idx) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        clients.push(ws);
        ws.on('message', (raw) => {
          const recvAt = Date.now();
          const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          if (msg.type === 'ball') {
            const seq = msg.seq as number;
            if (seq > TARGET_DELIVERIES) return;
            const seen = seenByClient[idx]!;
            if (seen.has(seq)) {
              duplicates += 1;
              return;
            }
            if (seq !== lastSeqByClient[idx]! + 1) {
              outOfOrder += 1;
            }
            seen.add(seq);
            lastSeqByClient[idx] = seq;
            totalBallMsgs += 1;
            const commitAt = commitTsBySeq.get(seq);
            if (commitAt !== undefined) ballLatencies.push(Math.max(0, recvAt - commitAt));
          } else if (msg.type === 'chat') {
            const id = (msg.message as { id: string }).id;
            if (chatSeenByClient[idx]!.has(id)) return;
            chatSeenByClient[idx]!.add(id);
            totalChatMsgs += 1;
            const commitAt = chatCommitTs.get(id);
            if (commitAt !== undefined) chatLatencies.push(Math.max(0, recvAt - commitAt));
          } else if (msg.type === 'leaderboard.updated' && idx === 0) {
            leaderboardEvents += 1;
          }
        });
        ws.once('open', () => resolve());
        ws.once('error', reject);
      }),
    ),
  );

  const rssStartMb = process.memoryUsage().rss / (1024 * 1024);
  const scheduler = new SimulatorScheduler(db.prisma, simService, {
    matchId,
    intervalMs: SIM_INTERVAL_MS,
    leaseDurationMs: 10_000,
    leaseRenewIntervalMs: 3_000,
  });
  scheduler.start();

  let approved201 = 0;
  let rejected422 = 0;
  let rateLimited429 = 0;
  let busy503 = 0;
  let predCreated = 0;

  const workloadPromise = (async () => {
    while (commitTsBySeq.size < 1) {
      await new Promise((r) => setTimeout(r, 100));
    }

    for (const fan of fans.slice(0, 6)) {
      const r = await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ innings: 1, over: 2, bucket: '6-10' }),
      });
      if (r.status === 201) predCreated += 1;
    }

    // Burst 12 simultaneous messages across 12 distinct users -> cap of 8 MUST hold (4 get 503!).
    const wave1 = await Promise.all(
      fans.map((fan, i) =>
        fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
          body: JSON.stringify({ text: i === 0 ? 'Sample __ABUSE__' : `Wave1 cheer ${i}` }),
        }),
      ),
    );
    for (const r of wave1) {
      if (r.status === 201) approved201 += 1;
      else if (r.status === 422) rejected422 += 1;
      else if (r.status === 429) rateLimited429 += 1;
      else if (r.status === 503) busy503 += 1;
    }

    // After permits release, verify follow-up requests succeed cleanly (no leaked permits!).
    const wave2 = await Promise.all(
      fans.slice(0, 4).map((fan, i) =>
        fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
          body: JSON.stringify({ text: `Post-burst check ${i}` }),
        }),
      ),
    );
    for (const r of wave2) {
      if (r.status === 201) approved201 += 1;
      else if (r.status === 503) busy503 += 1;
    }
  })();

  const startWait = Date.now();
  while (Date.now() - startWait < 160_000) {
    if (seenByClient.every((s) => s.size >= TARGET_DELIVERIES)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  await workloadPromise;
  await new Promise((r) => setTimeout(r, 500));

  const rssEndMb = process.memoryUsage().rss / (1024 * 1024);
  const permitsAfter = realModerator.activeCount();

  await scheduler.stop();
  unsubSim();
  for (const ws of clients) ws.close();
  await wsServer.close();
  chatPostRateLimiter.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));

  const sortedBallLat = [...ballLatencies].sort((a, b) => a - b);
  const sortedChatLat = [...chatLatencies].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < Math.min(TARGET_DELIVERIES, commitOrderTimes.length); i += 1) {
    gaps.push(commitOrderTimes[i]! - commitOrderTimes[i - 1]!);
  }

  console.log(
    JSON.stringify(
      {
        matchId,
        clients: CLIENT_COUNT,
        targetDeliveries: TARGET_DELIVERIES,
        ballMessagesDelivered: totalBallMsgs,
        missingBallMessages: CLIENT_COUNT * TARGET_DELIVERIES - totalBallMsgs,
        duplicates,
        outOfOrder,
        ballLatencyMs: {
          min: sortedBallLat[0] ?? null,
          mean: Number(
            (ballLatencies.reduce((a, b) => a + b, 0) / Math.max(1, ballLatencies.length)).toFixed(2),
          ),
          p50: percentile(sortedBallLat, 50),
          p95: percentile(sortedBallLat, 95),
          p99: percentile(sortedBallLat, 99),
          max: sortedBallLat[sortedBallLat.length - 1] ?? null,
          over1000ms: sortedBallLat.filter((x) => x > 1_000).length,
        },
        simulatorCadenceMs: {
          samples: gaps.length,
          min: Math.min(...gaps),
          avg: Number((gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length)).toFixed(1)),
          max: Math.max(...gaps),
          over3000ms: gaps.filter((g) => g > 3_000).length,
        },
        moderation: {
          configuredMaxConcurrent: MAX_CONCURRENT_MOD,
          observedPeakConcurrency: peakTransportConcurrency,
          permitsLeakedAfter: permitsAfter,
          transportCalls,
          approved201,
          rejected422,
          rateLimited429,
          busy503,
          actualChatFanout: totalChatMsgs,
          expectedChatFanout: approved201 * CLIENT_COUNT,
          chatLatencyMs: {
            min: sortedChatLat[0] ?? null,
            p50: percentile(sortedChatLat, 50),
            p95: percentile(sortedChatLat, 95),
            max: sortedChatLat[sortedChatLat.length - 1] ?? null,
          },
        },
        predictions: { created201: predCreated, leaderboardEvents },
        memoryRssMb: { start: Number(rssStartMb.toFixed(2)), end: Number(rssEndMb.toFixed(2)) },
      },
      null,
      2,
    ),
  );

  // Clean up benchmark data in FK-safe order.
  await db.prisma.chatMessage.deleteMany({ where: { matchId } });
  await db.prisma.prediction.deleteMany({ where: { matchId } });
  await db.prisma.overResult.deleteMany({ where: { matchCycle: { matchId } } });
  await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
  await db.prisma.innings.deleteMany({ where: { matchCycle: { matchId } } });
  await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
  await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
  await db.prisma.matchCycle.deleteMany({ where: { matchId } });
  await db.prisma.match.deleteMany({ where: { id: matchId } });
  await db.prisma.user.deleteMany({ where: { id: { in: fans.map((f) => f.id) } } });
  await db.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
