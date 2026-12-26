import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { createAuthRateLimiter, type AuthRateLimiter } from '../middleware/auth-rate-limit.js';
import { hashPassword } from '../modules/auth/password.js';
import { createChatRateLimiter } from '../modules/chat/index.js';
import { ensureMatchInitialized } from '../modules/simulator/index.js';
import { getTestDatabaseUrl } from './test-db.js';

const TEST_ENV = {
  jwtSecret: 'matches-api-test-jwt-secret-with-more-than-thirty-two-bytes',
  jwtExpiresIn: '24h',
  jwtIssuer: 'krikbuzz-live',
  jwtAudience: 'krikbuzz-live-api',
  bcryptRounds: 4,
  trustProxy: false,
  authRateLimitWindowMs: 60_000,
  authRateLimitMaxIp: 100,
  authRateLimitMaxLoginAccount: 50,
  authMaxConcurrentBcrypt: 20,
};

describe('matches & admin simulate APIs (krikbuzz_test)', () => {
  const runId = randomUUID().slice(0, 8);
  const matchId = `api-match-${runId}`;
  const fanEmail = `match-fan-${runId}@example.com`;
  const adminEmail = `match-admin-${runId}@example.com`;

  let db: DatabaseHandle;
  let rateLimiter: AuthRateLimiter;
  let server: Server;
  let baseUrl: string;
  let fanToken = '';
  let adminToken = '';
  let adminId = '';

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    await ensureMatchInitialized(db.prisma, matchId, { title: 'API Match Test', maxOvers: 2 });

    rateLimiter = createAuthRateLimiter({
      windowMs: TEST_ENV.authRateLimitWindowMs,
      maxIpRequests: TEST_ENV.authRateLimitMaxIp,
      maxLoginAccountRequests: TEST_ENV.authRateLimitMaxLoginAccount,
      maxConcurrentAuthOps: TEST_ENV.authMaxConcurrentBcrypt,
    });

    server = createServer(createApp({ prisma: db.prisma, env: TEST_ENV, rateLimiter }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const fanRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: fanEmail, password: 'FanPassword123', name: 'Match Fan' }),
    });
    fanToken = ((await fanRes.json()) as { token: string }).token;

    const adminHash = await hashPassword('AdminPassword123', TEST_ENV.bcryptRounds);
    const admin = await db.prisma.user.create({
      data: { email: adminEmail, passwordHash: adminHash, name: 'Match Admin', role: 'ADMIN' },
    });
    adminId = admin.id;
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: 'AdminPassword123' }),
    });
    adminToken = ((await adminLogin.json()) as { token: string }).token;
  });

  afterAll(async () => {
    rateLimiter?.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
    const cycles = await db.prisma.matchCycle.findMany({ where: { matchId }, select: { id: true } });
    const cycleIds = cycles.map((c) => c.id);
    if (cycleIds.length > 0) {
      await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.match.update({ where: { id: matchId }, data: { currentCycleId: null } });
      await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
      await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
    }
    await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
    await db.prisma.match.deleteMany({ where: { id: matchId } });
    await db.prisma.user.deleteMany({ where: { email: { in: [fanEmail, adminEmail] } } });
    await db.disconnect();
  });

  it('enforces 401/403/400/404 on POST /api/matches/:id/simulate and allows concurrent ADMIN steps', async () => {
    expect((await fetch(`${baseUrl}/api/matches/${matchId}/simulate`, { method: 'POST' })).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/matches/${matchId}/simulate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fanToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/matches/${matchId}/simulate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reset' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/matches/does-not-exist/simulate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(404);

    // Concurrent ADMIN requests serialize cleanly with unique increasing seq values
    const [r1, r2, r3] = await Promise.all(
      [1, 2, 3].map(() =>
        fetch(`${baseUrl}/api/matches/${matchId}/simulate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'step' }),
        }),
      ),
    );
    expect([r1!.status, r2!.status, r3!.status]).toStrictEqual([200, 200, 200]);
    const b1 = ((await r1!.json()) as { ball: { seq: number } }).ball.seq;
    const b2 = ((await r2!.json()) as { ball: { seq: number } }).ball.seq;
    const b3 = ((await r3!.json()) as { ball: { seq: number } }).ball.seq;
    expect([b1, b2, b3].sort((a, b) => a - b)).toStrictEqual([1, 2, 3]);
  });

  it('serves GET /api/matches and GET /api/matches/:id/balls?since= accurately', async () => {
    const matchesRes = await fetch(`${baseUrl}/api/matches`);
    expect(matchesRes.status).toBe(200);
    const matchesBody = (await matchesRes.json()) as { matches: Array<Record<string, unknown>> };
    const found = matchesBody.matches.find((m) => m.id === matchId);
    expect(found).toBeDefined();
    expect(found!.isSimulated).toBe(true);
    expect(found!.simEnabled).toBe(true);
    expect(found!.lastSeq).toBe(3);
    expect(found!.ownerId).toBeUndefined(); // Never leak internal lease state

    const scorecardRes = await fetch(`${baseUrl}/api/matches/${matchId}/scorecard`);
    expect(scorecardRes.status).toBe(200);
    const scorecard = (await scorecardRes.json()) as {
      matchId: string;
      cycleNumber: number;
      lastSeq: number;
      innings: Array<{
        inningsNumber: number;
        runs: number;
        wickets: number;
        overs: string;
        legalBalls: number;
        remainingLegalBalls: number;
        extras: { total: number; wides: number; noBalls: number; byes: number; legByes: number };
        strikerId: string | null;
        nonStrikerId: string | null;
        currentBowlerId: string | null;
        batting: Array<{ name: string; runs: number; balls: number; dismissal: string }>;
        bowling: Array<{ name: string; overs: string; runsConceded: number; wickets: number }>;
        fallOfWickets: Array<{ wicketNumber: number; scoreRuns: number; batterName: string }>;
      }>;
    };
    expect(scorecard.matchId).toBe(matchId);
    expect(scorecard.lastSeq).toBe(3);
    expect(scorecard.innings).toHaveLength(1);
    const inn1 = scorecard.innings[0]!;
    const currentInnings = found!.currentInnings as {
      runs: number;
      wickets: number;
      legalBalls: number;
      remainingLegalBalls: number;
    };
    expect(inn1.runs).toBe(currentInnings.runs);
    expect(inn1.wickets).toBe(currentInnings.wickets);
    expect(inn1.legalBalls).toBe(currentInnings.legalBalls);
    expect(inn1.remainingLegalBalls).toBe(currentInnings.remainingLegalBalls);
    expect(inn1.batting.length).toBeGreaterThanOrEqual(2);
    expect(inn1.bowling.length).toBeGreaterThanOrEqual(1);
    expect(typeof inn1.strikerId).toBe('string');
    expect(typeof inn1.nonStrikerId).toBe('string');
    expect(inn1.strikerId).not.toBe(inn1.nonStrikerId);
    expect(typeof inn1.currentBowlerId).toBe('string');
    expect(inn1.fallOfWickets).toHaveLength(inn1.wickets);
    expect(
      inn1.extras.wides + inn1.extras.noBalls + inn1.extras.byes + inn1.extras.legByes,
    ).toBe(inn1.extras.total);
    expect(
      inn1.batting.reduce((sum, b) => sum + b.runs, 0) + inn1.extras.total,
    ).toBe(inn1.runs);
    expect((await fetch(`${baseUrl}/api/matches/missing-match/scorecard`)).status).toBe(404);

    const allRes = await fetch(`${baseUrl}/api/matches/${matchId}/balls?since=0`);
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { balls: Array<{ type: string; seq: number }> };
    expect(allBody.balls.map((b) => b.seq)).toStrictEqual([1, 2, 3]);
    expect(allBody.balls.every((b) => b.type === 'ball')).toBe(true);

    const catchUpRes = await fetch(`${baseUrl}/api/matches/${matchId}/balls?since=1`);
    const catchUpBody = (await catchUpRes.json()) as { balls: Array<{ seq: number }> };
    expect(catchUpBody.balls.map((b) => b.seq)).toStrictEqual([2, 3]);

    const emptyRes = await fetch(`${baseUrl}/api/matches/${matchId}/balls?since=3`);
    expect(await emptyRes.json()).toStrictEqual({ balls: [] });

    // Validation & 404
    expect((await fetch(`${baseUrl}/api/matches/${matchId}/balls?since=-1`)).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/matches/${matchId}/balls?since=abc`)).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/matches/missing-match/balls?since=0`)).status).toBe(404);
  });

  it('blocks revoked ADMIN immediately on POST /api/matches/:id/simulate', async () => {
    await db.prisma.user.update({ where: { id: adminId }, data: { role: 'FAN' } });
    const res = await fetch(`${baseUrl}/api/matches/${matchId}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(403);
  });

  it('enforces bounded per-admin rate limit (429 + Retry-After) on POST /api/matches/:id/simulate', async () => {
    const limitedMatchId = `api-limit-${runId}`;
    await ensureMatchInitialized(db.prisma, limitedMatchId, { title: 'Simulate Limit Test', maxOvers: 2 });
    const limitedAdminEmail = `match-admin-lim-${runId}@example.com`;
    const limitedHash = await hashPassword('AdminPassword123', TEST_ENV.bcryptRounds);
    await db.prisma.user.create({
      data: { email: limitedAdminEmail, passwordHash: limitedHash, name: 'Limit Admin', role: 'ADMIN' },
    });
    const limitedLimiter = createChatRateLimiter({
      maxRequests: 2,
      windowMs: 60_000,
      keyStrategy: 'user',
      code: 'SIMULATE_RATE_LIMITED',
      message: 'Too many manual simulation requests.',
    });
    const limitedServer = createServer(
      createApp({ prisma: db.prisma, env: TEST_ENV, rateLimiter, simulateRateLimiter: limitedLimiter }),
    );
    await new Promise<void>((resolve) => limitedServer.listen(0, '127.0.0.1', resolve));
    const limitedUrl = `http://127.0.0.1:${(limitedServer.address() as AddressInfo).port}`;

    try {
      const loginRes = await fetch(`${limitedUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: limitedAdminEmail, password: 'AdminPassword123' }),
      });
      const token = ((await loginRes.json()) as { token: string }).token;

      const s1 = await fetch(`${limitedUrl}/api/matches/${limitedMatchId}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const s2 = await fetch(`${limitedUrl}/api/matches/${limitedMatchId}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const s3 = await fetch(`${limitedUrl}/api/matches/${limitedMatchId}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(s1.status).toBe(200);
      expect(s2.status).toBe(200);
      expect(s3.status).toBe(429);
      expect(Number(s3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      const errBody = (await s3.json()) as { code: string };
      expect(errBody.code).toBe('SIMULATE_RATE_LIMITED');
    } finally {
      limitedLimiter.close();
      await new Promise<void>((resolve) => limitedServer.close(() => resolve()));
      await db.prisma.ballDelivery.deleteMany({ where: { matchId: limitedMatchId } });
      const cycles = await db.prisma.matchCycle.findMany({ where: { matchId: limitedMatchId }, select: { id: true } });
      const cycleIds = cycles.map((c) => c.id);
      if (cycleIds.length > 0) {
        await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
        await db.prisma.match.update({ where: { id: limitedMatchId }, data: { currentCycleId: null } });
        await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
        await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
      }
      await db.prisma.simulatorLease.deleteMany({ where: { matchId: limitedMatchId } });
      await db.prisma.match.deleteMany({ where: { id: limitedMatchId } });
      await db.prisma.user.deleteMany({ where: { email: limitedAdminEmail } });
    }
  });
});
