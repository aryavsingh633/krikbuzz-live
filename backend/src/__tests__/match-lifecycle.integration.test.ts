import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { signAuthToken } from '../modules/auth/jwt.js';
import { hashPassword } from '../modules/auth/password.js';
import {
  DEMO_MATCH_2_ID,
  DEMO_MATCH_ID,
  ensureMatchInitialized,
  MatchCompletedError,
  SIMULATED_ENG_SA_TEAMS,
  SIMULATED_MATCH_PRESETS,
  SIMULATED_TEAMS,
  SimulatorScheduler,
  SimulatorService,
} from '../modules/simulator/index.js';
import { getTestDatabaseUrl } from './test-db.js';

function makeSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe('Match lifecycle: auto-loop (demo) vs stop-after-complete + admin restart (demo-2)', () => {
  const runId = randomUUID().slice(0, 8);
  const loopMatchId = `lc-loop-${runId}`;
  const stopMatchId = `lc-stop-${runId}`;
  const jwtSecret = `test-lc-secret-${runId}-abcdefghijklmnopqrstuvwxyz`;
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
  let loopSim: SimulatorService;
  let stopSim: SimulatorService;
  let fanUserId = '';
  let fanToken = '';
  let adminUserId = '';
  let adminToken = '';

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());

    await ensureMatchInitialized(db.prisma, loopMatchId, {
      title: 'IND vs AUS — Loop Test',
      maxOvers: 1,
      teams: [SIMULATED_TEAMS[0]!, SIMULATED_TEAMS[1]!],
    });
    await ensureMatchInitialized(db.prisma, stopMatchId, {
      title: 'ENG vs SA — Stop Test',
      maxOvers: 1,
      teams: [SIMULATED_ENG_SA_TEAMS[0]!, SIMULATED_ENG_SA_TEAMS[1]!],
    });

    loopSim = new SimulatorService(
      db.prisma,
      loopMatchId,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 50 },
      { enabled: false, maxAttempts: 3 },
      { enabled: false, maxAttempts: 3 },
      { autoRestartOnComplete: true },
    );
    stopSim = new SimulatorService(
      db.prisma,
      stopMatchId,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 50 },
      { enabled: false, maxAttempts: 3 },
      { enabled: false, maxAttempts: 3 },
      { autoRestartOnComplete: false },
    );
    await loopSim.recover();
    await stopSim.recover();

    const pwHash = await hashPassword('StrongPass!123', 4);
    const fanUser = await db.prisma.user.create({
      data: {
        name: 'Lifecycle Fan',
        email: `lc-fan-${runId}@example.com`,
        passwordHash: pwHash,
        role: 'FAN',
      },
    });
    const adminUser = await db.prisma.user.create({
      data: {
        name: 'Lifecycle Admin',
        email: `lc-admin-${runId}@example.com`,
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

    const app = createApp({
      prisma: db.prisma,
      env: testEnv,
      simulatorServices: { [loopMatchId]: loopSim, [stopMatchId]: stopSim },
    });
    httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    apiBaseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (httpServer) await new Promise<void>((r) => httpServer.close(() => r()));
    if (!db) return;
    const matchIds = [loopMatchId, stopMatchId];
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
  });

  it('configures demo to auto-loop and demo-2 to stop after completion', () => {
    expect(SIMULATED_MATCH_PRESETS[DEMO_MATCH_ID]?.autoRestartOnComplete).toBe(true);
    expect(SIMULATED_MATCH_PRESETS[DEMO_MATCH_2_ID]?.autoRestartOnComplete).toBe(false);
  });

  it('auto-loops demo-style match into Cycle 2 upon completion', async () => {
    const rand = makeSeededRandom(7);
    let sawNextCycle = false;
    for (let i = 0; i < 40; i += 1) {
      const res = await loopSim.stepDelivery({ random: rand });
      if (res.nextCycleCreated) {
        sawNextCycle = true;
        break;
      }
    }
    expect(sawNextCycle).toBe(true);
    const match = await db.prisma.match.findUniqueOrThrow({ where: { id: loopMatchId } });
    expect(match.simEnabled).toBe(true);
    const cycleCount = await db.prisma.matchCycle.count({ where: { matchId: loopMatchId } });
    expect(cycleCount).toBe(2);
  });

  it('stops demo-2-style match on completion, settles predictions, stays idle across restart, enforces RBAC, and prevents duplicate admin restarts', async () => {
    // Place an over prediction for Innings 1, Over 1 before stepping.
    const predRes = await fetch(`${apiBaseUrl}/api/matches/${stopMatchId}/predictions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    expect(predRes.status).toBe(201);

    const rand = makeSeededRandom(19);
    let completedEventSeq = 0;
    let sawCompleted = false;
    for (let i = 0; i < 40; i += 1) {
      const res = await stopSim.stepDelivery({ random: rand });
      if (res.event.matchCompleted) {
        expect(res.nextCycleCreated).toBe(false);
        completedEventSeq = res.event.seq;
        sawCompleted = true;
        break;
      }
    }
    expect(sawCompleted).toBe(true);

    // Predictions settled cleanly.
    const settled = await db.prisma.prediction.findMany({ where: { matchId: stopMatchId } });
    expect(settled).toHaveLength(1);
    expect(['SETTLED', 'VOIDED']).toContain(settled[0]?.status);

    // Match persisted as COMPLETED with simEnabled=false and final result intact.
    const matchAfterComplete = await db.prisma.match.findUniqueOrThrow({ where: { id: stopMatchId } });
    expect(matchAfterComplete.simEnabled).toBe(false);
    expect(Number(matchAfterComplete.lastSeq)).toBe(completedEventSeq);
    const cyclesAfterComplete = await db.prisma.matchCycle.findMany({ where: { matchId: stopMatchId } });
    expect(cyclesAfterComplete).toHaveLength(1);
    expect(cyclesAfterComplete[0]?.status).toBe('COMPLETED');
    expect(cyclesAfterComplete[0]?.resultSummary).toBeTruthy();

    // Direct stepDelivery() rejects with MatchCompletedError.
    await expect(stopSim.stepDelivery({ random: rand })).rejects.toThrow(MatchCompletedError);

    // HTTP manual step returns 409 MATCH_COMPLETED.
    const stepAfter = await fetch(`${apiBaseUrl}/api/matches/${stopMatchId}/simulate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'step' }),
    });
    expect(stepAfter.status).toBe(409);

    // Simulated backend restart + scheduler boot does NOT resume completed match.
    const restartedSvc = new SimulatorService(
      db.prisma,
      stopMatchId,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 50 },
      { enabled: false, maxAttempts: 3 },
      { enabled: false, maxAttempts: 3 },
      { autoRestartOnComplete: false },
    );
    await restartedSvc.recover();
    const sched = new SimulatorScheduler(db.prisma, restartedSvc, {
      matchId: stopMatchId,
      intervalMs: 100,
      leaseDurationMs: 2_000,
      leaseRenewIntervalMs: 200,
    });
    sched.start();
    await new Promise((r) => setTimeout(r, 350));
    await sched.stop();
    expect(sched.getMetrics().committedDeliveries).toBe(0);
    const ballCountIdle = await db.prisma.ballDelivery.count({ where: { matchId: stopMatchId } });
    expect(ballCountIdle).toBe(completedEventSeq);

    // GET /api/matches reports COMPLETED with resultSummary and simEnabled=false.
    const listBody = (await fetch(`${apiBaseUrl}/api/matches`).then((r) => r.json())) as {
      matches: Array<{ id: string; status: string; simEnabled: boolean; resultSummary: string | null }>;
    };
    const listed = listBody.matches.find((m) => m.id === stopMatchId);
    expect(listed?.status).toBe('COMPLETED');
    expect(listed?.simEnabled).toBe(false);
    expect(listed?.resultSummary).toBeTruthy();

    // Unauthorized restart attempts rejected (401 unauthenticated, 403 FAN).
    const unauthRestart = await fetch(`${apiBaseUrl}/api/matches/${stopMatchId}/simulate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'restart' }),
    });
    expect(unauthRestart.status).toBe(401);

    const fanRestart = await fetch(`${apiBaseUrl}/api/matches/${stopMatchId}/simulate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ action: 'restart' }),
    });
    expect(fanRestart.status).toBe(403);

    // Concurrent ADMIN restarts serialize strictly: exactly ONE 200 and ONE 409.
    const [r1, r2] = await Promise.all([
      fetch(`${apiBaseUrl}/api/matches/${stopMatchId}/simulate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ action: 'restart' }),
      }),
      fetch(`${apiBaseUrl}/api/matches/${stopMatchId}/simulate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ action: 'restart' }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Exactly 2 cycles exist, Cycle 1 history intact, Cycle 2 LIVE with simEnabled=true and monotonic seq.
    const allCycles = await db.prisma.matchCycle.findMany({
      where: { matchId: stopMatchId },
      orderBy: { cycleNumber: 'asc' },
    });
    expect(allCycles).toHaveLength(2);
    expect(allCycles[0]?.status).toBe('COMPLETED');
    expect(allCycles[1]?.status).toBe('LIVE');
    const restartedMatch = await db.prisma.match.findUniqueOrThrow({ where: { id: stopMatchId } });
    expect(restartedMatch.simEnabled).toBe(true);
    expect(Number(restartedMatch.lastSeq)).toBe(completedEventSeq);
    const preservedBalls = await db.prisma.ballDelivery.count({
      where: { matchId: stopMatchId, matchCycleId: allCycles[0]!.id },
    });
    expect(preservedBalls).toBe(completedEventSeq);
  });
});
