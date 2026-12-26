import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { createAuthRateLimiter, type AuthRateLimiter } from '../middleware/auth-rate-limit.js';
import { SimulatorService, ensureMatchInitialized } from '../modules/simulator/index.js';
import type { MatchAnalyticsDto } from '../modules/matches/matches.analytics.js';
import { getTestDatabaseUrl } from './test-db.js';

const TEST_ENV = {
  jwtSecret: 'analytics-api-test-jwt-secret-with-more-than-thirty-two-bytes',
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

describe('GET /api/matches/:id/analytics integration (krikbuzz_test)', () => {
  const runId = randomUUID().slice(0, 8);
  const matchId = `analytics-${runId}`;

  let db: DatabaseHandle;
  let rateLimiter: AuthRateLimiter;
  let server: Server;
  let baseUrl: string;
  let completedCycleNumber = 1;

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Analytics Integration', maxOvers: 2 });

    // Drive through at least one full cycle so historical cycle isolation & completed match are tested.
    const sim = new SimulatorService(db.prisma, matchId);
    for (let i = 0; i < 60; i += 1) {
      const committed = await sim.stepDelivery();
      if (committed.event.cycleNumber > 1) {
        completedCycleNumber = 1;
        break;
      }
    }

    rateLimiter = createAuthRateLimiter({
      windowMs: TEST_ENV.authRateLimitWindowMs,
      maxIpRequests: TEST_ENV.authRateLimitMaxIp,
      maxLoginAccountRequests: TEST_ENV.authRateLimitMaxLoginAccount,
      maxConcurrentAuthOps: TEST_ENV.authMaxConcurrentBcrypt,
    });

    server = createServer(createApp({ prisma: db.prisma, env: TEST_ENV, rateLimiter }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    rateLimiter?.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (db) {
      await db.prisma.aiJob.deleteMany({
        where: { payload: { path: ['matchId'], equals: matchId } },
      });
      await db.prisma.inningsSummary.deleteMany({ where: { matchId } });
      await db.prisma.pushNotificationJob.deleteMany({ where: { matchId } });
      await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
      await db.prisma.overResult.deleteMany({
        where: { matchCycle: { matchId } },
      });
      await db.prisma.innings.deleteMany({ where: { matchCycle: { matchId } } });
      await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
      await db.prisma.matchCycle.deleteMany({ where: { matchId } });
      await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
      await db.prisma.match.deleteMany({ where: { id: matchId } });
      await db.disconnect();
    }
  });

  it('returns reconciled analytics for the current cycle and isolates historical cycle #1', async () => {
    const currentRes = await fetch(`${baseUrl}/api/matches/${matchId}/analytics`);
    expect(currentRes.status).toBe(200);
    expect(currentRes.headers.get('cache-control')).toContain('no-store');
    const current = (await currentRes.json()) as MatchAnalyticsDto;
    expect(current.matchId).toBe(matchId);
    expect(current.isCurrentCycle).toBe(true);
    expect(current.availableCycles.length).toBeGreaterThanOrEqual(2);

    const histRes = await fetch(`${baseUrl}/api/matches/${matchId}/analytics?cycle=${completedCycleNumber}`);
    expect(histRes.status).toBe(200);
    const hist = (await histRes.json()) as MatchAnalyticsDto;
    expect(hist.cycleNumber).toBe(completedCycleNumber);
    expect(hist.cycleStatus).toBe('COMPLETED');
    expect(hist.isCurrentCycle).toBe(false);
    expect(hist.innings.length).toBe(2);

    // Every innings reconciles with persisted totals, boundaries, and partnership sums.
    for (const inn of hist.innings) {
      expect(inn.runsProgression[inn.runsProgression.length - 1]!.runs).toBe(inn.summary.runs);
      const partnershipTotal = inn.partnerships.reduce((sum, p) => sum + p.runs, 0);
      expect(partnershipTotal).toBe(inn.summary.runs);
      expect(
        inn.boundaries.boundaryRuns + inn.boundaries.nonBoundaryRuns + inn.boundaries.extrasTotal,
      ).toBe(inn.summary.runs);
      const overRuns = inn.overs.reduce((sum, o) => sum + o.totalRuns, 0);
      expect(overRuns).toBe(inn.summary.runs);
    }

    // Check historical cycle differs cleanly from current cycle sequences.
    expect(hist.lastIncludedSeq).toBeLessThan(current.lastIncludedSeq);
  });

  it('rejects invalid cycle params, missing cycles, and missing matches cleanly', async () => {
    const badCycle = await fetch(`${baseUrl}/api/matches/${matchId}/analytics?cycle=abc`);
    expect(badCycle.status).toBe(400);

    const zeroCycle = await fetch(`${baseUrl}/api/matches/${matchId}/analytics?cycle=0`);
    expect(zeroCycle.status).toBe(400);

    const missingCycle = await fetch(`${baseUrl}/api/matches/${matchId}/analytics?cycle=9999`);
    expect(missingCycle.status).toBe(404);

    const missingMatch = await fetch(`${baseUrl}/api/matches/does-not-exist-ui4/analytics`);
    expect(missingMatch.status).toBe(404);
  });
});
