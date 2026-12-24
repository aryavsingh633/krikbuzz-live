import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import {
  assessCommentaryCapacity,
  DurableAiBudgetManager,
} from '../modules/ai/index.js';
import { getTestDatabaseUrl } from './test-db.js';

describe('DurableAiBudgetManager (krikbuzz_test)', () => {
  let db: DatabaseHandle;
  const runModelPrefix = `p10-ledger-${randomUUID().slice(0, 8)}`;

  beforeEach(async () => {
    if (!db) {
      db = createDatabase(getTestDatabaseUrl());
    }
    await db.prisma.aiUsageEvent.deleteMany({
      where: { provider: 'groq' },
    });
  });

  afterAll(async () => {
    if (db) {
      await db.prisma.aiUsageEvent.deleteMany({
        where: { provider: 'groq' },
      });
      await db.disconnect();
    }
  });

  it('prevents concurrent oversubscription atomically via pg_advisory_xact_lock', async () => {
    const budget = new DurableAiBudgetManager(
      db.prisma,
      {
        provider: 'groq',
        maxRequestsPerMinute: 25,
        maxRequestsPerDay: 900,
        maxTokensPerMinute: 7_000,
        maxTokensPerDay: 180_000,
        maxConcurrent: 2,
        interactiveReservedRpm: 5,
        interactiveReservedRpd: 100,
        interactiveReservedTpd: 20_000,
      },
      { pruneIntervalMs: 0 },
    );

    const attempts = await Promise.all(
      Array.from({ length: 10 }, () =>
        budget.tryAcquireAsync('moderation', 400, `${runModelPrefix}-conc`),
      ),
    );
    const allowed = attempts.filter((r) => r.allowed);
    const denied = attempts.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(2);
    expect(denied).toHaveLength(8);
    expect(denied.every((d) => !d.allowed && d.reason === 'CONCURRENCY_LIMIT')).toBe(true);

    // Reconcile actual tokens cleanly and verify slots reopen.
    for (const a of allowed) {
      if (a.allowed && a.reservation.settle) {
        await a.reservation.settle({ outcome: 'SUCCEEDED', actualTokens: 180, statusCode: 200 });
      }
    }
    const snap = await budget.snapshotAsync();
    expect(snap.activeConcurrent).toBe(0);
    expect(snap.requestsLastDay).toBe(2);
    expect(snap.tokensLastDay).toBe(360);
  });

  it('enforces interactive reserves and persists usage + 429 cooldown across restarts', async () => {
    const cfg = {
      provider: 'groq' as const,
      maxRequestsPerMinute: 3,
      maxRequestsPerDay: 10,
      maxTokensPerMinute: 5_000,
      maxTokensPerDay: 50_000,
      maxConcurrent: 2,
      interactiveReservedRpm: 2,
      interactiveReservedRpd: 5,
      interactiveReservedTpd: 10_000,
    };

    const instance1 = new DurableAiBudgetManager(db.prisma, cfg, { pruneIntervalMs: 0 });
    const comm1 = await instance1.tryAcquireAsync('commentary', 500, `${runModelPrefix}-comm`);
    expect(comm1.allowed).toBe(true);
    if (comm1.allowed && comm1.reservation.settle) {
      await comm1.reservation.settle({ outcome: 'SUCCEEDED', actualTokens: 420, statusCode: 200 });
    }

    // Background commentary is capped at maxRpm - interactiveReservedRpm = 1.
    const comm2 = await instance1.tryAcquireAsync('commentary', 500, `${runModelPrefix}-comm`);
    expect(comm2.allowed).toBe(false);
    if (!comm2.allowed) expect(comm2.reason).toBe('GLOBAL_RPM_LIMIT');

    // Interactive moderation still gets reserved capacity!
    const mod1 = await instance1.tryAcquireAsync('moderation', 300, `${runModelPrefix}-mod`);
    expect(mod1.allowed).toBe(true);
    if (mod1.allowed && mod1.reservation.settle) {
      await mod1.reservation.settle({
        outcome: 'FAILED',
        statusCode: 429,
        retryAfterMs: 30_000,
      });
    }

    // Simulate backend restart with a brand-new manager instance.
    const instance2 = new DurableAiBudgetManager(db.prisma, cfg, { pruneIntervalMs: 0 });
    const snapAfterRestart = await instance2.snapshotAsync();
    expect(snapAfterRestart.requestsLastDay).toBe(2);
    // 420 actual (comm1) + 300 conservative estimate (failed 429 mod1) = 720.
    expect(snapAfterRestart.tokensLastDay).toBe(720);
    expect(snapAfterRestart.cooldownUntilMs).not.toBeNull();

    const blockedByCooldown = await instance2.tryAcquireAsync('ask', 200, `${runModelPrefix}-ask`);
    expect(blockedByCooldown.allowed).toBe(false);
    if (!blockedByCooldown.allowed) expect(blockedByCooldown.reason).toBe('COOLDOWN_429');
  });

  it('reclaims abandoned RESERVED rows conservatively as UNKNOWN and prunes only expired terminal rows', async () => {
    const budget = new DurableAiBudgetManager(
      db.prisma,
      {
        provider: 'groq',
        maxRequestsPerMinute: 10,
        maxRequestsPerDay: 100,
        maxTokensPerMinute: 10_000,
        maxTokensPerDay: 100_000,
        maxConcurrent: 1,
        interactiveReservedRpm: 2,
        interactiveReservedRpd: 10,
        interactiveReservedTpd: 5_000,
      },
      { pruneIntervalMs: 0, leaseMs: 10_000 },
    );

    // Seed an expired abandoned RESERVED row (simulated process crash mid-request).
    await db.prisma.$executeRaw`
      INSERT INTO ai_usage_events (provider, feature, model, outcome, estimated_tokens, accounted_tokens, lease_until)
      VALUES ('groq', 'commentary', ${runModelPrefix}, 'RESERVED', 600, 600, clock_timestamp() - interval '10 seconds')
    `;
    // Seed an old terminal row eligible for pruning (> 7 days).
    await db.prisma.$executeRaw`
      INSERT INTO ai_usage_events (provider, feature, model, outcome, estimated_tokens, accounted_tokens, lease_until, created_at, completed_at)
      VALUES ('groq', 'moderation', ${runModelPrefix}, 'SUCCEEDED', 200, 150,
              clock_timestamp() - interval '9 days',
              clock_timestamp() - interval '9 days',
              clock_timestamp() - interval '9 days')
    `;

    // Acquiring reclaims the expired reservation as UNKNOWN, frees concurrency slot, and keeps 600 accounted tokens.
    const next = await budget.tryAcquireAsync('ask', 300, `${runModelPrefix}-ask`);
    expect(next.allowed).toBe(true);
    if (next.allowed && next.reservation.settle) {
      await next.reservation.settle({ outcome: 'UNKNOWN' });
    }

    const rows = await db.prisma.aiUsageEvent.findMany({
      where: { model: { startsWith: runModelPrefix } },
      select: { outcome: true, accountedTokens: true },
    });
    expect(rows.filter((r) => r.outcome === 'UNKNOWN')).toHaveLength(2);
    expect(rows.filter((r) => r.outcome === 'UNKNOWN').reduce((s, r) => s + r.accountedTokens, 0)).toBe(900);

    const pruned = await budget.pruneExpired(7);
    expect(pruned).toBe(1);
  });

  it('assesses continuous commentary capacity honestly without hiding shortfalls', () => {
    const freeTier = assessCommentaryCapacity({
      simulatorIntervalMs: 2_000,
      batchSize: 5,
      maxRequestsPerDay: 900,
      maxTokensPerDay: 180_000,
      interactiveReservedRpd: 300,
      interactiveReservedTpd: 40_000,
    });
    expect(freeTier.dailyDeliveries).toBe(43_200);
    expect(freeTier.dailyBatches).toBe(8_640);
    expect(freeTier.supportsContinuousCoverage).toBe(false);
    expect(freeTier.requestCoveragePct).toBeLessThan(10);
    expect(freeTier.tokenCoveragePct).toBeLessThan(5);

    const paidTier = assessCommentaryCapacity({
      simulatorIntervalMs: 2_000,
      batchSize: 5,
      maxRequestsPerDay: 12_000,
      maxTokensPerDay: 15_000_000,
      interactiveReservedRpd: 1_000,
      interactiveReservedTpd: 1_000_000,
    });
    expect(paidTier.supportsContinuousCoverage).toBe(true);
    expect(paidTier.requestCoveragePct).toBe(100);
    expect(paidTier.tokenCoveragePct).toBe(100);
  });
});
