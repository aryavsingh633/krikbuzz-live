import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { ensureMatchInitialized, SimulatorService } from '../modules/simulator/index.js';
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

interface BallMsg {
  type: 'ball';
  seq: number;
  matchId: string;
  cycleNumber: number;
  innings: number;
}

function connectClient(url: string): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    const closed = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.once('close', (code, reason) => resClose({ code, reason: reason.toString('utf8') }));
    });
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    ws.once('open', () => resolve({ ws, messages, closed }));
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

describe('WebSocket integration tests (krikbuzz_test)', () => {
  const runId = randomUUID().slice(0, 8);
  const matchA = `ws-a-${runId}`;
  const matchB = `ws-b-${runId}`;
  const createdMatchIds = [matchA, matchB];

  let db: DatabaseHandle;
  let server: Server;
  let wsHub: WebSocketHub;
  let wsServer: ReturnType<typeof attachWebSocketServer>;
  let simA: SimulatorService;
  let simB: SimulatorService;
  let wsBaseUrl = '';

  const config: WsConfig = {
    heartbeatIntervalMs: 30_000,
    reconcileIntervalMs: 250,
    maxConnections: 60,
    maxConcurrentUpgrades: 30,
    maxPayloadBytes: 2_048,
    maxBufferedBytes: 1_048_576,
    replayBatchSize: 5,
    maxReplayBufferEvents: 500,
    maxConcurrentReplays: 10,
    allowedOrigins: ['http://localhost:5173'],
    shutdownCloseTimeoutMs: 1_500,
    maxUrlLength: 1_024,
  };

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    await ensureMatchInitialized(db.prisma, matchA, { title: 'WS Test A', maxOvers: 1 });
    await ensureMatchInitialized(db.prisma, matchB, { title: 'WS Test B', maxOvers: 1 });

    simA = new SimulatorService(db.prisma, matchA);
    simB = new SimulatorService(db.prisma, matchB);

    server = createServer((_req, res) => {
      res.writeHead(404).end();
    });
    const dataAccess = createPrismaWsDataAccess(db.prisma);
    wsHub = new WebSocketHub(dataAccess, config);
    await wsHub.attachSimulator(matchA, simA);
    await wsHub.attachSimulator(matchB, simB);
    wsHub.start();
    wsServer = attachWebSocketServer(server, wsHub, dataAccess, config);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    wsBaseUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await wsServer?.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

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
    await db.disconnect();
  });

  it('broadcasts live canonical ball events with match isolation and ignores rolled-back deliveries', async () => {
    const clientA = await connectClient(`${wsBaseUrl}/ws?matchId=${matchA}`);
    const clientB = await connectClient(`${wsBaseUrl}/ws?matchId=${matchB}`);

    // Wait for `connected` envelopes
    await waitFor(() => clientA.messages.length >= 1 && clientB.messages.length >= 1);

    // Rolled-back delivery must NOT broadcast
    await expect(
      simA.stepDelivery({
        deliveryGenerator: () => {
          throw new Error('forced rollback');
        },
      }),
    ).rejects.toThrow('forced rollback');

    // Commit 2 concurrent deliveries on matchA + 1 on matchB
    await Promise.all([
      simA.stepDelivery({ random: createSeededRandom(1) }),
      simA.stepDelivery({ random: createSeededRandom(2) }),
      simB.stepDelivery({ random: createSeededRandom(3) }),
    ]);

    await waitFor(
      () =>
        clientA.messages.filter((m) => m.type === 'ball').length === 2 &&
        clientB.messages.filter((m) => m.type === 'ball').length === 1,
    );

    const ballsA = clientA.messages.filter((m) => m.type === 'ball') as unknown as BallMsg[];
    const ballsB = clientB.messages.filter((m) => m.type === 'ball') as unknown as BallMsg[];
    expect(ballsA.map((b) => b.seq)).toStrictEqual([1, 2]);
    expect(ballsA.every((b) => b.matchId === matchA)).toBe(true);
    expect(ballsB.map((b) => b.seq)).toStrictEqual([1]);
    expect(ballsB[0]!.matchId).toBe(matchB);

    clientA.ws.close();
    clientB.ws.close();
    await Promise.all([clientA.closed, clientB.closed]);
  });

  it('replays across multiple batches, innings, and match cycles while live deliveries commit', async () => {
    const rand = createSeededRandom(42);
    // Advance matchA across 2 full innings + cycle rollover (~16+ balls, >3 replay batches of size 5)
    for (let i = 0; i < 18; i++) {
      await simA.stepDelivery({ random: rand });
    }

    const beforeReconnect = await db.prisma.match.findUniqueOrThrow({ where: { id: matchA } });
    const reconnecting = await connectClient(`${wsBaseUrl}/ws?matchId=${matchA}&since=0`);

    // Concurrently commit 5 more live deliveries during replay!
    for (let i = 0; i < 5; i++) {
      await simA.stepDelivery({ random: rand });
    }

    const finalMatch = await db.prisma.match.findUniqueOrThrow({ where: { id: matchA } });
    expect(Number(finalMatch.lastSeq)).toBeGreaterThan(Number(beforeReconnect.lastSeq));

    await waitFor(
      () => reconnecting.messages.filter((m) => m.type === 'ball').length === Number(finalMatch.lastSeq),
    );

    const received = reconnecting.messages.filter((m) => m.type === 'ball') as unknown as BallMsg[];
    expect(received.map((b) => b.seq)).toStrictEqual(
      Array.from({ length: Number(finalMatch.lastSeq) }, (_, i) => i + 1),
    );
    // Confirm replay crossed both innings 2 and cycle 2
    expect(received.some((b) => b.innings === 2)).toBe(true);
    expect(received.some((b) => b.cycleNumber >= 2)).toBe(true);

    reconnecting.ws.close();
    await reconnecting.closed;
  });

  it('recovers missed post-commit notifications via reconciliation in strict sequence order', async () => {
    const live = await connectClient(`${wsBaseUrl}/ws?matchId=${matchB}`);
    await waitFor(() => live.messages.length >= 1);

    // Commit directly via an unattached SimulatorService (simulates dropped notification!)
    const detachedSim = new SimulatorService(db.prisma, matchB);
    await detachedSim.stepDelivery({ random: createSeededRandom(7) });
    await detachedSim.stepDelivery({ random: createSeededRandom(8) });

    await waitFor(() => live.messages.filter((m) => m.type === 'ball').length === 2);
    const balls = live.messages.filter((m) => m.type === 'ball') as unknown as BallMsg[];
    expect(balls.map((b) => b.seq)).toStrictEqual([2, 3]);

    live.ws.close();
    await live.closed;
  });

  it('rejects unknown matches, oversized inbound messages, and enforces clean connection cleanup', async () => {
    // Unknown match -> HTTP 404 on upgrade
    await expect(connectClient(`${wsBaseUrl}/ws?matchId=does-not-exist`)).rejects.toThrow(/404/);

    // Oversized inbound frame -> closed with 1009 (Message Too Big)
    const client = await connectClient(`${wsBaseUrl}/ws?matchId=${matchB}`);
    await waitFor(() => client.messages.length >= 1);
    client.ws.send('x'.repeat(config.maxPayloadBytes + 512));
    const closeInfo = await client.closed;
    expect(closeInfo.code).toBe(1009);

    // Unexpected small inbound message -> closed with 1003 (read-only public stream)
    const c2 = await connectClient(`${wsBaseUrl}/ws?matchId=${matchB}`);
    await waitFor(() => c2.messages.length >= 1);
    c2.ws.send(JSON.stringify({ type: 'hack' }));
    const closeInfo2 = await c2.closed;
    expect(closeInfo2.code).toBe(1003);

    await waitFor(() => wsHub.getMetrics().activeConnections === 0);
  });

  it('closes active connections cleanly on graceful hub shutdown', async () => {
    const tempServer = createServer();
    const tempData = createPrismaWsDataAccess(db.prisma);
    const tempHub = new WebSocketHub(tempData, { ...config, heartbeatIntervalMs: 80 });
    await tempHub.ensureCoordinator(matchB);
    tempHub.start();
    const tempWs = attachWebSocketServer(tempServer, tempHub, tempData, config);
    await new Promise<void>((r) => tempServer.listen(0, '127.0.0.1', r));
    const url = `ws://127.0.0.1:${(tempServer.address() as AddressInfo).port}/ws?matchId=${matchB}`;

    const client = await connectClient(url);
    await waitFor(() => tempHub.getMetrics().activeConnections === 1);

    await tempWs.close();
    const closed = await client.closed;
    expect(closed.code).toBe(1001);
    expect(tempHub.getMetrics().activeConnections).toBe(0);

    await new Promise<void>((r) => tempServer.close(() => r()));
  });
});
