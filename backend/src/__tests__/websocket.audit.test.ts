import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { createAuthRateLimiter } from '../middleware/auth-rate-limit.js';
import type { BallDto } from '../modules/matches/matches.types.js';
import { ensureMatchInitialized, SimulatorService } from '../modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  MatchPublicationCoordinator,
  ReplaySemaphore,
  WebSocketHub,
  type WsConfig,
  type WsDataAccess,
} from '../modules/websocket/index.js';
import { getTestDatabaseUrl } from './test-db.js';

function makeBall(seq: number, matchId = 'demo'): BallDto {
  return {
    type: 'ball',
    seq,
    matchId,
    cycleNumber: 1,
    innings: 1,
    over: 1,
    ballInOver: seq,
    deliveryIndexInOver: seq,
    isLegal: true,
    battingRuns: 1,
    extraType: 'NONE',
    extraRuns: 0,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    totalRuns: 1,
    isBoundary: false,
    completedRuns: 1,
    isWicket: false,
    wicketType: null,
    batter: 'R. Sharma',
    nonStriker: 'Y. Jaiswal',
    bowler: 'M. Starc',
    dismissedPlayer: null,
    eventCode: '1',
    description: `0.${seq} dot`,
    commentary: null,
    score: { runs: seq, wickets: 0, overs: `0.${seq}`, legalBalls: seq, runRate: 6 },
    createdAt: '2026-12-22T12:00:00.000Z',
  };
}

function makeFakeSocket(bufferedAmount = 0) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let terminated = false;
  let closed = false;
  const sent: string[] = [];
  const fake = {
    readyState: 1,
    get bufferedAmount() {
      return bufferedAmount;
    },
    on(evt: string, fn: (...args: unknown[]) => void) {
      listeners.set(evt, [...(listeners.get(evt) ?? []), fn]);
    },
    send(payload: string, cb?: (err?: Error) => void) {
      sent.push(payload);
      cb?.();
    },
    ping() {
      // Simulate unresponsive client (never emits pong).
    },
    close() {
      closed = true;
      fake.readyState = 3;
    },
    terminate() {
      terminated = true;
      fake.readyState = 3;
    },
    get wasTerminated() {
      return terminated;
    },
    get wasClosed() {
      return closed;
    },
    get sent() {
      return sent;
    },
  };
  return fake;
}

const BASE_CONFIG: WsConfig = {
  heartbeatIntervalMs: 30_000,
  reconcileIntervalMs: 1_000,
  maxConnections: 2,
  maxConcurrentUpgrades: 1,
  maxPayloadBytes: 2_048,
  maxBufferedBytes: 1_000,
  replayBatchSize: 10,
  maxReplayBufferEvents: 50,
  maxConcurrentReplays: 1,
  allowedOrigins: ['http://localhost:5173'],
  shutdownCloseTimeoutMs: 1_000,
  maxUrlLength: 1_024,
  upgradeTimeoutMs: 250,
};

describe('Phase 5 WebSocket reliability audit tests', () => {
  const runId = randomUUID().slice(0, 8);
  const matchId = `ws-audit-${runId}`;
  let db: DatabaseHandle;

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    await ensureMatchInitialized(db.prisma, matchId, { title: 'WS Audit', maxOvers: 2 });
  });

  afterAll(async () => {
    await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
    const cycles = await db.prisma.matchCycle.findMany({ where: { matchId }, select: { id: true } });
    const cycleIds = cycles.map((c) => c.id);
    if (cycleIds.length > 0) {
      await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
      await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
    }
    await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
    await db.prisma.match.deleteMany({ where: { id: matchId } });
    await db.disconnect();
  });

  it('prunes cancelled ReplaySemaphore waiters and enforces waiter cap', async () => {
    const sem = new ReplaySemaphore(1, 2);
    expect(await sem.acquire(() => false)).toBe(true);

    let cancelled = false;
    const p1 = sem.acquire(() => cancelled);
    const p2 = sem.acquire(() => false);
    // Third waiter exceeds cap=2 -> immediately rejected without blocking!
    expect(await sem.acquire(() => false)).toBe(false);
    expect(sem.getWaiterCount()).toBe(2);

    cancelled = true;
    sem.release();
    expect(await p1).toBe(false);
    expect(await p2).toBe(true);
    expect(sem.getWaiterCount()).toBe(0);
    sem.release();
  });

  it('coalesces bursts of notifications in O(1) memory during DB failure and recovers cleanly', async () => {
    let fail = true;
    const emitted: number[] = [];
    const dataAccess: WsDataAccess = {
      async getMatchLastSeq() {
        return 3n;
      },
      async fetchBalls(_m, gtSeq, lteSeq) {
        if (fail) throw new Error('simulated db outage');
        return [makeBall(1), makeBall(2), makeBall(3)].filter(
          (b) => BigInt(b.seq) > gtSeq && BigInt(b.seq) <= lteSeq,
        );
      },
    };

    const coord = new MatchPublicationCoordinator('demo', 0n, dataAccess, 10, {
      onBroadcast: (_m, env) => emitted.push(env.seq),
      onDuplicateIgnored: () => undefined,
      onGapRecovered: () => undefined,
      onReconcileRun: () => undefined,
      onReconcileError: () => undefined,
    });

    await Promise.all([
      coord.notifyCommitted(1n),
      coord.notifyCommitted(2n),
      coord.notifyCommitted(3n),
    ]);
    expect(emitted).toStrictEqual([]);
    expect(coord.getLastBroadcastSeq()).toBe(0n);

    fail = false;
    await coord.reconcile();
    expect(emitted).toStrictEqual([1, 2, 3]);
    expect(coord.getLastBroadcastSeq()).toBe(3n);
  });

  it('isolates slow consumers (bufferedAmount) and terminates heartbeat-unresponsive dead sockets', async () => {
    const dataAccess: WsDataAccess = {
      async getMatchLastSeq() {
        return 1n;
      },
      async fetchBalls(_m, gtSeq, lteSeq) {
        return [makeBall(1), makeBall(2)].filter(
          (b) => BigInt(b.seq) > gtSeq && BigInt(b.seq) <= lteSeq,
        );
      },
    };

    const hub = new WebSocketHub(dataAccess, { ...BASE_CONFIG, maxConnections: 10, heartbeatIntervalMs: 40 });
    await hub.ensureCoordinator('ephemeral');

    const slow = makeFakeSocket(BASE_CONFIG.maxBufferedBytes + 10);
    const healthy = makeFakeSocket(0);

    hub.registerConnection(slow as unknown as WebSocket, 'ephemeral', null, 1n);
    hub.registerConnection(healthy as unknown as WebSocket, 'ephemeral', null, 1n);
    expect(hub.getMetrics().activeConnections).toBe(2);

    // Broadcast seq 2 -> slow client terminated & removed; healthy client receives seq 2!
    await hub.notifyCommittedDelivery('ephemeral', 2n);
    expect(slow.wasTerminated).toBe(true);
    expect(hub.getMetrics().slowClientDisconnects).toBe(1);
    expect(healthy.sent.some((s) => s.includes('"seq":2'))).toBe(true);

    // Start heartbeat sweep -> unresponsive healthy socket terminated after 2 sweeps!
    hub.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(healthy.wasTerminated).toBe(true);
    expect(hub.getMetrics().heartbeatTimeouts).toBe(1);
    expect(hub.getMetrics().activeConnections).toBe(0);

    await hub.close();
  });

  it('enforces maxConnections (503) and upgradeTimeoutMs (503) on real HTTP upgrades', async () => {
    let hangLookup = false;
    const dataAccess: WsDataAccess = {
      async getMatchLastSeq() {
        if (hangLookup) {
          await new Promise((r) => setTimeout(r, 800));
        }
        return 0n;
      },
      async fetchBalls() {
        return [];
      },
    };

    const hub = new WebSocketHub(dataAccess, { ...BASE_CONFIG, maxConnections: 1, maxConcurrentUpgrades: 2 });
    const server = createServer();
    const attached = attachWebSocketServer(server, hub, dataAccess, {
      ...BASE_CONFIG,
      maxConnections: 1,
      maxConcurrentUpgrades: 2,
      upgradeTimeoutMs: 120,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws?matchId=demo`;

    const c1 = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      c1.once('open', () => resolve());
      c1.once('error', reject);
    });

    // Second connection hits maxConnections=1 -> rejected with HTTP 503
    await expect(
      new Promise<void>((resolve, reject) => {
        const c2 = new WebSocket(url);
        c2.once('open', () => resolve());
        c2.once('error', reject);
      }),
    ).rejects.toThrow(/503/);

    c1.close();
    await new Promise((r) => setTimeout(r, 80));

    // Stalled DB lookup hits upgradeTimeoutMs=120 -> rejected with HTTP 503
    hangLookup = true;
    await expect(
      new Promise<void>((resolve, reject) => {
        const c3 = new WebSocket(url);
        c3.once('open', () => resolve());
        c3.once('error', reject);
      }),
    ).rejects.toThrow(/503/);

    await attached.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('returns consistent GET /api/matches snapshots under concurrent simulator commits and measures recovery latency', async () => {
    const sim = new SimulatorService(db.prisma, matchId);
    const rateLimiter = createAuthRateLimiter({
      windowMs: 60_000,
      maxIpRequests: 100,
      maxLoginAccountRequests: 50,
      maxConcurrentAuthOps: 10,
    });
    const server: Server = createServer(
      createApp({
        prisma: db.prisma,
        env: {
          jwtSecret: 'ws-audit-test-jwt-secret-with-more-than-thirty-two-bytes',
          jwtExpiresIn: '24h',
          jwtIssuer: 'krikbuzz-live',
          jwtAudience: 'krikbuzz-live-api',
          bcryptRounds: 4,
          trustProxy: false,
          authRateLimitWindowMs: 60_000,
          authRateLimitMaxIp: 100,
          authRateLimitMaxLoginAccount: 50,
          authMaxConcurrentBcrypt: 10,
        },
        rateLimiter,
      }),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const httpBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // Concurrently advance 6 balls while reading /api/matches repeatedly
      const commits = (async () => {
        for (let i = 0; i < 6; i++) {
          await sim.stepDelivery();
        }
      })();
      const snapshots: Array<{ lastSeq: number; runs: number; legalBalls: number }> = [];
      const reads = (async () => {
        for (let i = 0; i < 8; i++) {
          const r = await fetch(`${httpBase}/api/matches`);
          const j = (await r.json()) as {
            matches: Array<{ id: string; lastSeq: number; currentInnings: { runs: number; legalBalls: number } }>;
          };
          const m = j.matches.find((x) => x.id === matchId);
          if (m) {
            snapshots.push({
              lastSeq: m.lastSeq,
              runs: m.currentInnings.runs,
              legalBalls: m.currentInnings.legalBalls,
            });
          }
        }
      })();
      await Promise.all([commits, reads]);

      // Every snapshot's score MUST match the exact committed ball_deliveries row at `lastSeq`!
      for (const s of snapshots) {
        if (s.lastSeq === 0) {
          expect(s.runs).toBe(0);
          continue;
        }
        const row = await db.prisma.ballDelivery.findUniqueOrThrow({
          where: { matchId_seq: { matchId, seq: BigInt(s.lastSeq) } },
        });
        expect(s.runs).toBe(row.scoreRunsAfter);
        expect(s.legalBalls).toBe(row.legalBallsAfter);
      }

      // Measure missed-notification reconciliation recovery latency explicitly.
      const dataAccess = createPrismaWsDataAccess(db.prisma);
      const hub = new WebSocketHub(dataAccess, { ...BASE_CONFIG, maxConnections: 10, reconcileIntervalMs: 200 });
      await hub.ensureCoordinator(matchId);
      const fake = makeFakeSocket(0);
      hub.registerConnection(fake as unknown as WebSocket, matchId, null, 6n);
      hub.start();

      const tCommit = Date.now();
      await sim.stepDelivery(); // seq 7 committed WITHOUT notifying hub!
      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          if (fake.sent.some((p) => p.includes('"seq":7'))) {
            clearInterval(t);
            resolve();
          } else if (Date.now() - start > 3_000) {
            clearInterval(t);
            reject(new Error('Reconciliation did not recover seq 7'));
          }
        }, 10);
      });
      console.log(`[ws-audit] Missed-notification recovery latency (200ms sweep): ${Date.now() - tCommit}ms`);
      await hub.close();
    } finally {
      rateLimiter.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
