/**
 * Phase 10 Multi-Scenario WebSocket Load & Capacity Benchmark (isolated krikbuzz_test).
 * Supports configurable client count, deliveries, and interval:
 *   npm --workspace=backend exec tsx scripts/ws-scale-phase10.ts --clients=100 --deliveries=60 --intervalMs=500
 *
 * Latency measurement method:
 *   Captures monotonic Date.now() immediately when `onDeliveryCommitted` fires after the
 *   PostgreSQL transaction commits, then subtracts that timestamp when each native `ws`
 *   client receives the parsed `ball` frame over loopback TCP.
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createDatabase } from '../src/db/prisma.js';
import { ensureMatchInitialized, SimulatorScheduler, SimulatorService } from '../src/modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from '../src/modules/websocket/index.js';
import { getTestDatabaseUrl } from '../src/__tests__/test-db.js';

function getArg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  if (!hit) return fallback;
  const n = Number(hit.slice(prefix.length));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

async function main() {
  const CLIENT_COUNT = getArg('clients', 100);
  const TARGET_DELIVERIES = getArg('deliveries', 60);
  const INTERVAL_MS = getArg('intervalMs', 500);
  const matchId = `ws-p10-${CLIENT_COUNT}-${randomUUID().slice(0, 8)}`;

  const db = createDatabase(getTestDatabaseUrl());
  await ensureMatchInitialized(db.prisma, matchId, { title: `WS Scale ${CLIENT_COUNT}`, maxOvers: 20 });
  const simService = new SimulatorService(db.prisma, matchId, { enabled: false });
  await simService.recover();

  const wsConfig: WsConfig = {
    heartbeatIntervalMs: 30_000,
    reconcileIntervalMs: 1_000,
    maxConnections: Math.max(600, CLIENT_COUNT + 50),
    maxConcurrentUpgrades: Math.max(200, CLIENT_COUNT),
    maxPayloadBytes: 16_384,
    maxBufferedBytes: 1_048_576,
    replayBatchSize: 500,
    maxReplayBufferEvents: 500,
    maxConcurrentReplays: 50,
    allowedOrigins: [],
    shutdownCloseTimeoutMs: 2_000,
    maxUrlLength: 2_048,
  };

  const wsDataAccess = createPrismaWsDataAccess(db.prisma);
  const wsHub = new WebSocketHub(wsDataAccess, wsConfig);
  const app = createApp({ prisma: db.prisma, env: {
    jwtSecret: 'phase10-ws-scale-secret-at-least-32-bytes-long-ok',
    jwtExpiresIn: '1h',
    jwtIssuer: 'krikbuzz-live',
    jwtAudience: 'krikbuzz-live-api',
    bcryptRounds: 4,
    trustProxy: false,
    authRateLimitWindowMs: 60_000,
    authRateLimitMaxIp: 500,
    authRateLimitMaxLoginAccount: 500,
    authMaxConcurrentBcrypt: 50,
  }, demoSimulatorService: simService });

  const server = createServer(app);
  await wsHub.attachSimulator(matchId, simService);
  wsHub.start();
  const wsServer = attachWebSocketServer(server, wsHub, wsDataAccess, wsConfig);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const wsUrl = `ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=0`;

  const commitTsBySeq = new Map<number, number>();
  const commitTimes: number[] = [];
  const unsub = simService.onDeliveryCommitted((ev) => {
    const ts = Date.now();
    commitTsBySeq.set(ev.seq, ts);
    commitTimes.push(ts);
  });

  const seenByClient = Array.from({ length: CLIENT_COUNT }, () => new Set<number>());
  const lastSeqByClient = new Array<number>(CLIENT_COUNT).fill(0);
  const latencies: number[] = [];
  let totalMsgs = 0;
  let duplicates = 0;
  let outOfOrder = 0;
  let disconnects = 0;
  let errors = 0;

  const clients: WebSocket[] = [];
  const connectStart = Date.now();
  await Promise.all(
    Array.from({ length: CLIENT_COUNT }, (_, idx) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        clients.push(ws);
        ws.on('message', (raw) => {
          const recvAt = Date.now();
          const msg = JSON.parse(raw.toString('utf8')) as { type?: string; seq?: number };
          if (msg.type !== 'ball' || typeof msg.seq !== 'number') return;
          if (msg.seq > TARGET_DELIVERIES) return;
          if (seenByClient[idx]!.has(msg.seq)) {
            duplicates += 1;
            return;
          }
          if (msg.seq !== lastSeqByClient[idx]! + 1) outOfOrder += 1;
          seenByClient[idx]!.add(msg.seq);
          lastSeqByClient[idx] = msg.seq;
          totalMsgs += 1;
          const cTs = commitTsBySeq.get(msg.seq);
          if (cTs !== undefined) latencies.push(Math.max(0, recvAt - cTs));
        });
        ws.on('error', () => {
          errors += 1;
        });
        ws.on('close', () => {
          disconnects += 1;
        });
        ws.once('open', () => resolve());
        ws.once('error', reject);
      }),
    ),
  );
  const connectMs = Date.now() - connectStart;
  const cpuStart = process.cpuUsage();
  const rssStartMb = process.memoryUsage().rss / (1024 * 1024);

  const scheduler = new SimulatorScheduler(db.prisma, simService, {
    matchId,
    intervalMs: INTERVAL_MS,
    leaseDurationMs: 10_000,
    leaseRenewIntervalMs: 3_000,
  });
  scheduler.start();

  const waitStart = Date.now();
  let peakPgConns = 0;
  const maxWaitMs = Math.max(60_000, TARGET_DELIVERIES * INTERVAL_MS + 30_000);
  while (Date.now() - waitStart < maxWaitMs) {
    if (seenByClient.every((s) => s.size >= TARGET_DELIVERIES)) break;
    if (commitTimes.length % 15 === 0) {
      const conns = await db.prisma.$queryRaw<Array<{ cnt: bigint }>>`
        SELECT COUNT(*) AS cnt FROM pg_stat_activity WHERE datname = current_database()
      `;
      peakPgConns = Math.max(peakPgConns, Number(conns[0]?.cnt ?? 0));
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  const cpuDiff = process.cpuUsage(cpuStart);
  const rssEndMb = process.memoryUsage().rss / (1024 * 1024);
  const unexpectedDisconnects = disconnects;

  await scheduler.stop();
  unsub();
  for (const ws of clients) ws.close();
  await wsServer.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));

  const sorted = [...latencies].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < Math.min(TARGET_DELIVERIES, commitTimes.length); i += 1) {
    gaps.push(commitTimes[i]! - commitTimes[i - 1]!);
  }

  console.log(
    JSON.stringify(
      {
        matchId,
        clients: CLIENT_COUNT,
        intervalMs: INTERVAL_MS,
        targetDeliveries: TARGET_DELIVERIES,
        connectMs,
        expectedMsgs: CLIENT_COUNT * TARGET_DELIVERIES,
        receivedMsgs: totalMsgs,
        missingMsgs: CLIENT_COUNT * TARGET_DELIVERIES - totalMsgs,
        duplicates,
        outOfOrder,
        unexpectedDisconnects,
        errors,
        latencyMs: {
          min: sorted[0] ?? null,
          mean: Number((latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length)).toFixed(2)),
          p50: percentile(sorted, 50),
          p95: percentile(sorted, 95),
          p99: percentile(sorted, 99),
          max: sorted[sorted.length - 1] ?? null,
          over1000ms: sorted.filter((x) => x > 1_000).length,
        },
        simulatorCadenceMs: {
          samples: gaps.length,
          min: gaps.length > 0 ? Math.min(...gaps) : null,
          avg: gaps.length > 0 ? Number((gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(1)) : null,
          max: gaps.length > 0 ? Math.max(...gaps) : null,
          over3000ms: gaps.filter((g) => g > 3_000).length,
        },
        cpuMs: {
          user: Number((cpuDiff.user / 1000).toFixed(1)),
          system: Number((cpuDiff.system / 1000).toFixed(1)),
        },
        memoryRssMb: {
          start: Number(rssStartMb.toFixed(2)),
          end: Number(rssEndMb.toFixed(2)),
        },
        peakPgConnections: peakPgConns,
      },
      null,
      2,
    ),
  );

  // Cleanup synthetic test match
  const cycles = await db.prisma.matchCycle.findMany({ where: { matchId }, select: { id: true } });
  const cycleIds = cycles.map((c) => c.id);
  if (cycleIds.length > 0) {
    await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
    await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
    await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
    await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
    await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
  } else {
    await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
  }
  await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
  await db.prisma.match.deleteMany({ where: { id: matchId } });
  await db.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
