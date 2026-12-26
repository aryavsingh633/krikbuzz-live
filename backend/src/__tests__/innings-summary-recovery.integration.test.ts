import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import {
  AiInningsSummaryWorker,
  buildInningsSummaryDedupeKey,
  computeSummaryRetryBackoffMs,
  enqueueInningsSummaryJobInTx,
  getInningsSummariesForMatch,
  type InningsSummaryService,
} from '../modules/innings-summary/index.js';
import { ensureMatchInitialized, SimulatorService } from '../modules/simulator/index.js';
import { getTestDatabaseUrl } from './test-db.js';

function makeSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function makeValidHighlights() {
  return [
    {
      factId: 'INNINGS_TOTAL',
      category: 'innings_total' as const,
      title: 'Innings total posted',
      description: 'IND completed their allocated overs in the innings.',
      factLine: 'IND posted a final total',
    },
    {
      factId: 'BOUNDARIES',
      category: 'boundaries' as const,
      title: 'Boundary tally',
      description: 'Boundaries recorded during the completed innings.',
      factLine: 'Boundaries recorded',
    },
    {
      factId: 'EXTRAS',
      category: 'extras' as const,
      title: 'Extras summary',
      description: 'Extras conceded by the bowling side in this innings.',
      factLine: 'Extras conceded',
    },
  ];
}

describe('Innings summary reliability, quota deferral, retry hints & matchStats fallback', () => {
  const runId = randomUUID().slice(0, 8);
  const matchId = `is-rec-${runId}`;
  let db: DatabaseHandle;
  let sim: SimulatorService;
  const completedInnings: Array<{ id: string; cycleId: string; cycleNumber: number; inningsNumber: 1 | 2; terminalSeq: number }> = [];

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Summary Recovery Test', maxOvers: 1 });
    sim = new SimulatorService(
      db.prisma,
      matchId,
      { enabled: false, maxAttempts: 3, maxPendingBacklog: 50 },
      { enabled: true, maxAttempts: 3 },
      { enabled: false, maxAttempts: 3 },
    );
    await sim.recover();

    const rand = makeSeededRandom(42);
    // Step through 2 full cycles so we have 4 completed innings with deterministic persisted deliveries.
    for (let i = 0; i < 60 && completedInnings.length < 4; i += 1) {
      const res = await sim.stepDelivery({ random: rand });
      if (res.event.inningsCompleted) {
        const inn = await db.prisma.innings.findFirstOrThrow({
          where: {
            matchCycle: { matchId, cycleNumber: res.event.cycleNumber },
            inningsNumber: res.event.inningsNumber,
          },
          select: { id: true, matchCycleId: true },
        });
        completedInnings.push({
          id: inn.id,
          cycleId: inn.matchCycleId,
          cycleNumber: res.event.cycleNumber,
          inningsNumber: res.event.inningsNumber,
          terminalSeq: res.event.seq,
        });
      }
    }
    expect(completedInnings.length).toBeGreaterThanOrEqual(3);
  });

  afterAll(async () => {
    if (!db) return;
    await db.prisma.inningsSummary.deleteMany({ where: { matchId } });
    await db.prisma.aiJob.deleteMany({
      where: { payload: { path: ['matchId'], equals: matchId } },
    });
    await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
    const cycles = await db.prisma.matchCycle.findMany({
      where: { matchId },
      select: { id: true },
    });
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

  it('uses patient backoff for transient network/timeout errors and fast backoff for validation', () => {
    const fixedRand = () => 0.5;
    expect(computeSummaryRetryBackoffMs(1, 'AI_NETWORK_ERROR', fixedRand)).toBe(30_000);
    expect(computeSummaryRetryBackoffMs(2, 'AI_TIMEOUT', fixedRand)).toBe(90_000);
    expect(computeSummaryRetryBackoffMs(3, 'AI_NETWORK_ERROR', fixedRand)).toBe(180_000);
    expect(computeSummaryRetryBackoffMs(1, 'VALIDATION_BAD', fixedRand)).toBe(5_000);
  });

  it('defers quota failures without consuming retries, respects Retry-After, and recovers automatically', async () => {
    const inn = completedInnings[0]!;
    const dedupeKey = buildInningsSummaryDedupeKey(inn.id);

    // Duplicate enqueue must safely no-op.
    const dupInserted = await db.prisma.$transaction((tx) =>
      enqueueInningsSummaryJobInTx(
        tx,
        {
          matchId,
          matchCycleId: inn.cycleId,
          cycleNumber: inn.cycleNumber,
          inningsId: inn.id,
          inningsNumber: inn.inningsNumber,
          terminalSeq: inn.terminalSeq,
        },
        { maxAttempts: 3 },
      ),
    );
    expect(dupInserted).toBe(false);

    // Make only this innings' job runnable for this test by isolating matchId and deferring others.
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET run_after = clock_timestamp() + INTERVAL '1 hour'
      WHERE job_type = 'INNINGS_SUMMARY'
        AND payload->>'matchId' = ${matchId}
        AND dedupe_key <> ${dedupeKey}
    `;
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET run_after = clock_timestamp() - INTERVAL '1 second'
      WHERE dedupe_key = ${dedupeKey}
    `;

    let calls = 0;
    const mockService: InningsSummaryService = {
      async generateSummary() {
        calls += 1;
        if (calls === 1) {
          return { ok: false, errorCode: 'AI_RATE_LIMITED', permanent: false, retryAfterMs: 12_000 };
        }
        return { ok: true, highlights: makeValidHighlights(), provider: 'mock', model: 'mock-m' };
      },
    };
    const worker = new AiInningsSummaryWorker(db.prisma, mockService, {
      enabled: true,
      hasCredentialsAndModel: true,
      pollIntervalMs: 1_000,
      leaseMs: 30_000,
      matchId,
    });

    const first = await worker.runOnce();
    expect(first.deferred).toBe(1);
    expect(first.failed).toBe(0);

    const deferredRow = await db.prisma.aiJob.findUniqueOrThrow({ where: { dedupeKey } });
    expect(deferredRow.status).toBe('PENDING');
    expect(deferredRow.attempts).toBe(0); // Quota deferral MUST NOT consume retries!
    expect(deferredRow.lastError).toBe('AI_RATE_LIMITED');
    expect(deferredRow.runAfter.getTime()).toBeGreaterThan(Date.now() + 8_000);

    // API exposes UNAVAILABLE + factual matchStats while deferred.
    const deferredApi = await getInningsSummariesForMatch(db.prisma, matchId, inn.cycleNumber);
    expect(deferredApi.status).toBe('OK');
    if (deferredApi.status === 'OK') {
      const entry = deferredApi.data.summaries.find((e) => e.inningsId === inn.id);
      expect(entry?.status).toBe('UNAVAILABLE');
      expect(entry?.summary).toBeNull();
      expect(entry?.matchStats).not.toBeNull();
      expect(entry?.matchStats?.maxOvers).toBe(1);
    }

    // Advance run_after and confirm recovery succeeds cleanly on next run.
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET run_after = clock_timestamp() - INTERVAL '1 second'
      WHERE dedupe_key = ${dedupeKey}
    `;
    const second = await worker.runOnce();
    expect(second.completed).toBe(1);

    // Reset job back to PENDING and prove worker NEVER regenerates an already-saved canonical summary!
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET status = 'PENDING', run_after = clock_timestamp() - INTERVAL '1 second'
      WHERE dedupe_key = ${dedupeKey}
    `;
    const callsBeforeSkip = calls;
    const third = await worker.runOnce();
    expect(third.completed).toBe(1);
    expect(calls).toBe(callsBeforeSkip); // Zero extra AI calls!

    // Once summary exists, historical API returns canonical summary and matchStats: null.
    const doneApi = await getInningsSummariesForMatch(db.prisma, matchId, inn.cycleNumber);
    expect(doneApi.status).toBe('OK');
    if (doneApi.status === 'OK') {
      const entry = doneApi.data.summaries.find((e) => e.inningsId === inn.id);
      expect(entry?.status).toBe('COMPLETED');
      expect(entry?.summary?.highlights).toHaveLength(3);
      expect(entry?.matchStats).toBeNull();
    }
  });

  it('passes previous validation rejection reason on retry and marks permanent failure after timeout exhaustion', async () => {
    const valInn = completedInnings[1]!;
    const timeoutInn = completedInnings[2]!;
    const valKey = buildInningsSummaryDedupeKey(valInn.id);
    const timeoutKey = buildInningsSummaryDedupeKey(timeoutInn.id);

    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET run_after = clock_timestamp() + INTERVAL '1 hour'
      WHERE job_type = 'INNINGS_SUMMARY'
        AND payload->>'matchId' = ${matchId}
        AND dedupe_key <> ${valKey}
    `;
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET run_after = clock_timestamp() - INTERVAL '1 second'
      WHERE dedupe_key = ${valKey}
    `;

    const seenHints: Array<string | null | undefined> = [];
    let attempt = 0;
    const retryService: InningsSummaryService = {
      async generateSummary(_ctx, opts) {
        seenHints.push(opts?.previousValidationError);
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            errorCode: 'VALIDATION_UNSUPPORTED_TERM_BEST_OVER',
            permanent: false,
            retryAfterMs: null,
          };
        }
        return { ok: true, highlights: makeValidHighlights(), provider: 'mock', model: 'mock-m' };
      },
    };
    const retryWorker = new AiInningsSummaryWorker(db.prisma, retryService, {
      enabled: true,
      hasCredentialsAndModel: true,
      pollIntervalMs: 1_000,
      leaseMs: 30_000,
      matchId,
    });

    const r1 = await retryWorker.runOnce();
    expect(r1.retried).toBe(1);
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET run_after = clock_timestamp() - INTERVAL '1 second'
      WHERE dedupe_key = ${valKey}
    `;
    const r2 = await retryWorker.runOnce();
    expect(r2.completed).toBe(1);
    expect(seenHints).toEqual([null, 'VALIDATION_UNSUPPORTED_TERM_BEST_OVER']);

    // Exhaust AI_TIMEOUT attempts -> FAILED with factual matchStats exposed.
    await db.prisma.$executeRaw`
      UPDATE ai_jobs SET run_after = clock_timestamp() - INTERVAL '1 second', max_attempts = 2, attempts = 1
      WHERE dedupe_key = ${timeoutKey}
    `;
    const timeoutService: InningsSummaryService = {
      async generateSummary() {
        return { ok: false, errorCode: 'AI_TIMEOUT', permanent: false, retryAfterMs: null };
      },
    };
    const timeoutWorker = new AiInningsSummaryWorker(db.prisma, timeoutService, {
      enabled: true,
      hasCredentialsAndModel: true,
      pollIntervalMs: 1_000,
      leaseMs: 30_000,
      matchId,
    });
    const t1 = await timeoutWorker.runOnce();
    expect(t1.failed).toBe(1);

    const failedApi = await getInningsSummariesForMatch(db.prisma, matchId, timeoutInn.cycleNumber);
    expect(failedApi.status).toBe('OK');
    if (failedApi.status === 'OK') {
      const entry = failedApi.data.summaries.find((e) => e.inningsId === timeoutInn.id);
      expect(entry?.status).toBe('FAILED');
      expect(entry?.errorCode).toBe('AI_TIMEOUT');
      expect(entry?.summary).toBeNull();
      expect(entry?.matchStats).not.toBeNull();
      expect(entry?.matchStats?.totalRuns).toBeGreaterThanOrEqual(0);
    }
  });
});
