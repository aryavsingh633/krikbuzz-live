import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { createAuthRateLimiter, type AuthRateLimiter } from '../middleware/auth-rate-limit.js';
import {
  applyDelivery,
  type DeliveryInput,
  type InningsState,
} from '../modules/scoring/index.js';
import {
  ensureMatchInitialized,
  LeaseLostError,
  OverResultConflictError,
  selectBowlerId,
  selectIncomingBatterId,
  SimulatorScheduler,
  SimulatorService,
  tryAcquireOrRenewLease,
  type GeneratedDelivery,
} from '../modules/simulator/index.js';
import { getTestDatabaseUrl } from './test-db.js';

function createSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type TestDeliveryInput = DistributiveOmit<DeliveryInput, 'bowlerId'> & { bowlerId?: string };

function makeDelivery(state: InningsState, input: TestDeliveryInput): GeneratedDelivery {
  const bowlerId = input.bowlerId ?? selectBowlerId(state, () => 0);
  const full = { ...input, bowlerId } as DeliveryInput;
  const completedRuns =
    input.completedRuns ??
    (input.extraType === 'NONE' && !input.isBoundary ? input.battingRuns : 0);
  const incomingBatterId = input.wicket
    ? (input.incomingBatterId ?? selectIncomingBatterId(state))
    : null;
  return {
    input: {
      ...full,
      incomingBatterId: incomingBatterId ?? undefined,
    } as DeliveryInput,
    completedRuns,
    incomingBatterId,
  };
}

describe('Phase 4 technical audit regression suite (krikbuzz_test)', () => {
  const runId = randomUUID().slice(0, 8);
  const createdMatchIds: string[] = [];
  let db: DatabaseHandle;
  let testDbUrl: string;

  const newMatchId = (label: string) => {
    const id = `audit-${label}-${runId}`;
    createdMatchIds.push(id);
    return id;
  };

  beforeAll(() => {
    testDbUrl = getTestDatabaseUrl();
    db = createDatabase(testDbUrl);
  });

  afterAll(async () => {
    if (createdMatchIds.length > 0) {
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
    }
    await db.disconnect();
  });

  it('rejects a delayed stale transaction whose lease expires while waiting on matches FOR UPDATE (clock_timestamp)', async () => {
    const matchId = newMatchId('lock-expiry');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Lock Expiry Audit', maxOvers: 2 });

    // Acquire a short 1.2s lease for owner-a.
    const lease = await tryAcquireOrRenewLease(db.prisma, matchId, 'owner-a', 1_200);
    expect(lease).not.toBeNull();

    // Hold an external row lock on `matches` so owner-a's tx BEGINS before expiry,
    // blocks on FOR UPDATE, and evaluates lease_until AFTER wall-clock expiry.
    const blocker = new pg.Client({ connectionString: testDbUrl });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM matches WHERE id = $1 FOR UPDATE', [matchId]);

      const service = new SimulatorService(db.prisma, matchId);
      let emitted = 0;
      service.onDeliveryCommitted(() => {
        emitted += 1;
      });

      const stepPromise = service.stepDelivery({
        lease: { ownerId: lease!.ownerId, fencingEpoch: lease!.fencingEpoch },
      });

      // Wait until the 1.2s lease has definitely expired while tx waits for lock.
      await new Promise((r) => setTimeout(r, 1_550));
      await blocker.query('COMMIT');

      await expect(stepPromise).rejects.toBeInstanceOf(LeaseLostError);
      expect(emitted).toBe(0);

      const match = await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } });
      expect(match.lastSeq).toBe(0n);
      const count = await db.prisma.ballDelivery.count({ where: { matchId } });
      expect(count).toBe(0);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end();
    }
  }, 15_000);

  it('coordinates two competing schedulers and concurrent non-owner manual steps without corrupting lease or seq', async () => {
    const matchId = newMatchId('dual-sched');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Dual Scheduler Audit', maxOvers: 2 });

    const serviceA = new SimulatorService(db.prisma, matchId);
    const serviceB = new SimulatorService(db.prisma, matchId);
    const nonOwnerAdminService = new SimulatorService(db.prisma, matchId);

    const schedA = new SimulatorScheduler(db.prisma, serviceA, {
      matchId,
      ownerId: 'sched-a',
      intervalMs: 110,
      leaseDurationMs: 2_500,
      leaseRenewIntervalMs: 800,
    });
    const schedB = new SimulatorScheduler(db.prisma, serviceB, {
      matchId,
      ownerId: 'sched-b',
      intervalMs: 110,
      leaseDurationMs: 2_500,
      leaseRenewIntervalMs: 800,
    });

    schedA.start();
    schedB.start();

    // Wait briefly so one scheduler establishes leadership.
    await new Promise((r) => setTimeout(r, 250));
    const initialLease = await db.prisma.simulatorLease.findUniqueOrThrow({ where: { matchId } });

    // Fire 3 concurrent manual "admin" steps via a separate non-owner SimulatorService.
    const manualResults = await Promise.all([
      nonOwnerAdminService.stepDelivery({ random: createSeededRandom(11) }),
      nonOwnerAdminService.stepDelivery({ random: createSeededRandom(22) }),
      nonOwnerAdminService.stepDelivery({ random: createSeededRandom(33) }),
    ]);
    expect(manualResults).toHaveLength(3);

    // Confirm lease ownership & fencing epoch were NOT invalidated by manual steps.
    const afterManualLease = await db.prisma.simulatorLease.findUniqueOrThrow({ where: { matchId } });
    expect(afterManualLease.ownerId).toBe(initialLease.ownerId);
    expect(afterManualLease.fencingEpoch).toBe(initialLease.fencingEpoch);

    // Let schedulers continue briefly, then stop cleanly.
    await new Promise((r) => setTimeout(r, 300));
    await Promise.all([schedA.stop(), schedB.stop()]);

    const rows = await db.prisma.ballDelivery.findMany({
      where: { matchId },
      orderBy: { seq: 'asc' },
      select: { seq: true },
    });
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(rows.map((r) => Number(r.seq))).toStrictEqual(
      Array.from({ length: rows.length }, (_, i) => i + 1),
    );
  });

  it('rolls back atomically on conflicting over_results and accepts an exact duplicate match idempotently', async () => {
    const matchId = newMatchId('over-conflict');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Over Conflict Audit', maxOvers: 2 });
    const service = new SimulatorService(db.prisma, matchId);

    // Score 5 dots (over 1, legalBalls = 5).
    for (let i = 0; i < 5; i++) {
      await service.stepDelivery({
        deliveryGenerator: (st) =>
          makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }),
      });
    }

    const matchBefore = await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } });
    const inningsBefore = await db.prisma.innings.findFirstOrThrow({
      where: { matchCycleId: matchBefore.currentCycleId!, inningsNumber: 1 },
    });

    // Inject a CONFLICTING existing over_results row (99 runs instead of 0).
    await db.prisma.overResult.create({
      data: {
        inningsId: inningsBefore.id,
        matchCycleId: matchBefore.currentCycleId!,
        inningsNumber: 1,
        overNumber: 1,
        status: 'COMPLETED',
        totalRuns: 99,
        actualBucket: 'BUCKET_11P',
      },
    });

    let emitted = 0;
    service.onDeliveryCommitted(() => {
      emitted += 1;
    });

    await expect(
      service.stepDelivery({
        deliveryGenerator: (st) =>
          makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }),
      }),
    ).rejects.toBeInstanceOf(OverResultConflictError);

    // Verify full atomic rollback: zero partial writes, no seq gap, no event emitted.
    expect(emitted).toBe(0);
    const matchAfterFail = await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } });
    expect(matchAfterFail.lastSeq).toBe(5n);
    expect(await db.prisma.ballDelivery.count({ where: { matchId } })).toBe(5);
    const inningsAfterFail = await db.prisma.innings.findUniqueOrThrow({
      where: { id: inningsBefore.id },
    });
    expect(inningsAfterFail.legalBalls).toBe(5);

    // Now update the row to MATCH the true calculated result (0 runs, BUCKET_0_5) and retry.
    await db.prisma.overResult.update({
      where: { inningsId_overNumber: { inningsId: inningsBefore.id, overNumber: 1 } },
      data: { totalRuns: 0, actualBucket: 'BUCKET_0_5' },
    });
    const ok = await service.stepDelivery({
      deliveryGenerator: (st) =>
        makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }),
    });
    expect(ok.event.seq).toBe(6);
    expect(await db.prisma.overResult.count({ where: { inningsId: inningsBefore.id } })).toBe(1);
  });

  it('does not block commits on slow/rejecting post-commit listeners and supports unsubscribe', async () => {
    const matchId = newMatchId('listener');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Listener Audit', maxOvers: 2 });
    const service = new SimulatorService(db.prisma, matchId);

    let slowStarted = false;
    let slowFinished = false;
    let fastCalls = 0;

    const unsubSlow = service.onDeliveryCommitted(async () => {
      slowStarted = true;
      await new Promise((r) => setTimeout(r, 350));
      slowFinished = true;
    });
    service.onDeliveryCommitted(async () => {
      throw new Error('async listener rejection must be isolated');
    });
    const unsubFast = service.onDeliveryCommitted(() => {
      fastCalls += 1;
    });

    await service.stepDelivery({ random: createSeededRandom(1) });

    // Must return strictly before the async slow listener finishes (deterministic, no CPU-load flake).
    expect(slowFinished).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(slowStarted).toBe(true);
    expect(fastCalls).toBe(1);

    // Unsubscribe works cleanly.
    unsubSlow();
    unsubFast();
    await service.stepDelivery({ random: createSeededRandom(2) });
    await new Promise((r) => setTimeout(r, 30));
    expect(fastCalls).toBe(1);

    // Also verify failing deliveryGenerator rolls back cleanly and emits nothing.
    await expect(
      service.stepDelivery({
        deliveryGenerator: () => {
          throw new Error('simulated mid-step failure');
        },
      }),
    ).rejects.toThrow('simulated mid-step failure');
    expect((await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } })).lastSeq).toBe(2n);
    // Let slow listener finish before afterAll disconnects DB.
    await new Promise((r) => setTimeout(r, 260));
  });

  it('completes 3+ match cycles and controlled WIN_BY_RUNS, WIN_BY_WICKETS, TIE, and extras-chase outcomes', async () => {
    const multiId = newMatchId('3cycles');
    await ensureMatchInitialized(db.prisma, multiId, { title: 'Three Cycles Audit', maxOvers: 2 });
    const multiSvc = new SimulatorService(db.prisma, multiId);
    const rand = createSeededRandom(999);

    let completed = 0;
    for (let i = 0; i < 160 && completed < 3; i++) {
      const res = await multiSvc.stepDelivery({ random: rand });
      if (res.nextCycleCreated) completed += 1;
    }
    expect(completed).toBe(3);

    const cycles = await db.prisma.matchCycle.findMany({
      where: { matchId: multiId },
      orderBy: { cycleNumber: 'asc' },
      include: { innings: { orderBy: { inningsNumber: 'asc' } } },
    });
    expect(cycles.length).toBeGreaterThanOrEqual(4);
    expect(cycles.filter((c) => c.status === 'LIVE')).toHaveLength(1);
    for (let idx = 0; idx < 3; idx++) {
      const c = cycles[idx]!;
      expect(c.cycleNumber).toBe(idx + 1);
      expect(c.status).toBe('COMPLETED');
      expect(c.innings).toHaveLength(2);
      expect(c.innings[1]!.targetRuns).toBe(c.innings[0]!.totalRuns + 1);
      // Teams swap between innings 1 & 2
      expect(c.innings[1]!.battingTeamId).toBe(c.innings[0]!.bowlingTeamId);
      expect(c.resultSummary).toBeTruthy();

      // Verify over_results totals match SUM(ball_deliveries.total_runs)
      const overResults = await db.prisma.overResult.findMany({
        where: { matchCycleId: c.id },
      });
      for (const or of overResults) {
        const sumAgg = await db.prisma.ballDelivery.aggregate({
          where: { inningsId: or.inningsId, overNumber: or.overNumber },
          _sum: { totalRuns: true },
        });
        expect(or.totalRuns).toBe(sumAgg._sum.totalRuns ?? 0);
      }
    }

    // Controlled outcomes: WIN_BY_RUNS, WIN_BY_WICKETS, TIE, and WIDE winning chase on 6th legal ball / mid-over.
    const runScenario = async (
      label: string,
      inn1RunsPerBall: number,
      inn2Deliveries: (st: InningsState, ballIdx: number) => GeneratedDelivery,
    ) => {
      const id = newMatchId(label);
      await ensureMatchInitialized(db.prisma, id, { title: label, maxOvers: 1 });
      const svc = new SimulatorService(db.prisma, id);
      // Complete innings 1 (6 legal balls).
      for (let i = 0; i < 6; i++) {
        await svc.stepDelivery({
          deliveryGenerator: (st) =>
            makeDelivery(st, {
              extraType: 'NONE',
              battingRuns: inn1RunsPerBall,
              isBoundary: inn1RunsPerBall === 4 || inn1RunsPerBall === 6,
              completedRuns: inn1RunsPerBall === 4 || inn1RunsPerBall === 6 ? 0 : inn1RunsPerBall,
            }),
        });
      }
      let idx = 0;
      while (idx < 12) {
        const res = await svc.stepDelivery({
          deliveryGenerator: (st) => inn2Deliveries(st, idx++),
        });
        if (res.nextCycleCreated) return res.event.matchResult;
      }
      throw new Error(`Scenario ${label} did not finish`);
    };

    const winRuns = await runScenario('win-runs', 2, (st) =>
      makeDelivery(st, { extraType: 'NONE', battingRuns: 1, isBoundary: false, completedRuns: 1 }),
    );
    expect(winRuns?.status).toBe('WIN_BY_RUNS');

    const tie = await runScenario('tie', 2, (st) =>
      makeDelivery(st, { extraType: 'NONE', battingRuns: 2, isBoundary: false, completedRuns: 2 }),
    );
    expect(tie?.status).toBe('TIE');

    // Chase 13 (12+1) with two sixes + winning WIDE on 3rd delivery (incomplete over VOIDED).
    const winWide = await runScenario('win-wide', 2, (st, idx) =>
      idx < 2
        ? makeDelivery(st, { extraType: 'NONE', battingRuns: 6, isBoundary: true, completedRuns: 0 })
        : makeDelivery(st, { extraType: 'WIDE', additionalRuns: 0, isBoundary: false, completedRuns: 0 }),
    );
    expect(winWide?.status).toBe('WIN_BY_WICKETS');

    // Winning delivery on 6th legal ball (12+1 = 13: five 2s + one 3 -> exact 6th legal ball).
    const winLastBall = await runScenario('win-6th', 2, (st, idx) =>
      idx < 5
        ? makeDelivery(st, { extraType: 'NONE', battingRuns: 2, isBoundary: false, completedRuns: 2 })
        : makeDelivery(st, { extraType: 'NONE', battingRuns: 3, isBoundary: false, completedRuns: 3 }),
    );
    expect(winLastBall?.status).toBe('WIN_BY_WICKETS');
    if (winLastBall?.status === 'WIN_BY_WICKETS') {
      expect(winLastBall.ballsRemaining).toBe(0);
    }
  }, 15_000);

  it('replays tricky persisted delivery types losslessly and recovers cleanly at every boundary', async () => {
    const matchId = newMatchId('lossless');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Lossless Replay Audit', maxOvers: 2 });
    const service = new SimulatorService(db.prisma, matchId);

    const script: Array<(st: InningsState) => GeneratedDelivery> = [
      // 1. Boundary 4
      (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 4, isBoundary: true, completedRuns: 0 }),
      // 2. All-run 4 (NOT boundary)
      (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 4, isBoundary: false, completedRuns: 4 }),
      // 3. Wide (+1 extra)
      (st) => makeDelivery(st, { extraType: 'WIDE', additionalRuns: 1, isBoundary: false, completedRuns: 1 }),
      // 4. No-ball + batting runs (sets free hit)
      (st) => makeDelivery(st, { extraType: 'NO_BALL', battingRuns: 2, byeRuns: 0, legByeRuns: 0, isBoundary: false, completedRuns: 2 }),
      // 5. Free-hit delivery (legal dot clears free hit)
      (st) => makeDelivery(st, { extraType: 'NONE', battingRuns: 0, isBoundary: false, completedRuns: 0 }),
      // 6. No-ball + bye (sets free hit again)
      (st) => makeDelivery(st, { extraType: 'NO_BALL', battingRuns: 0, byeRuns: 1, legByeRuns: 0, isBoundary: false, completedRuns: 1 }),
      // 7. Free-hit non-striker run-out with 1 completed run
      (st) =>
        makeDelivery(st, {
          extraType: 'NONE',
          battingRuns: 0,
          isBoundary: false,
          completedRuns: 1,
          wicket: { type: 'RUN_OUT', dismissedRole: 'NON_STRIKER' },
        }),
      // 8. Leg-bye
      (st) => makeDelivery(st, { extraType: 'LEG_BYE', extraRuns: 2, isBoundary: false, completedRuns: 2 }),
      // 9. HIT_WICKET on legal ball
      (st) =>
        makeDelivery(st, {
          extraType: 'NONE',
          battingRuns: 0,
          isBoundary: false,
          completedRuns: 0,
          wicket: { type: 'HIT_WICKET', dismissedRole: 'STRIKER' },
        }),
      // 10. Final ball of over 1 (striker run-out)
      (st) =>
        makeDelivery(st, {
          extraType: 'NONE',
          battingRuns: 0,
          isBoundary: false,
          completedRuns: 0,
          wicket: { type: 'RUN_OUT', dismissedRole: 'STRIKER' },
        }),
    ];

    let incrementalState: InningsState | null = null;
    for (let i = 0; i < script.length; i++) {
      // Recover after every single delivery with a fresh SimulatorService to verify recovery at
      // mid-over, after no-ball/free-hit, after wicket, and after over completion!
      const prev: InningsState | null = incrementalState;
      const step = await service.stepDelivery({ deliveryGenerator: script[i]! });
      if (prev) {
        // Compute direct pure scoring reference
        const g = script[i]!(prev);
        incrementalState = applyDelivery(prev, { ...g.input, seq: BigInt(step.event.seq) }).state;
      } else {
        const fresh = new SimulatorService(db.prisma, matchId);
        incrementalState = (await fresh.recover()).inningsState;
      }

      const fresh = new SimulatorService(db.prisma, matchId);
      const recovered = await fresh.recover();
      expect(recovered.inningsState.totalRuns).toBe(incrementalState.totalRuns);
      expect(recovered.inningsState.wickets).toBe(incrementalState.wickets);
      expect(recovered.inningsState.legalBalls).toBe(incrementalState.legalBalls);
      expect(recovered.inningsState.extras).toStrictEqual(incrementalState.extras);
      expect(recovered.inningsState.freeHit).toBe(incrementalState.freeHit);
      expect(recovered.inningsState.strikerId).toBe(incrementalState.strikerId);
      expect(recovered.inningsState.nonStrikerId).toBe(incrementalState.nonStrikerId);
      expect(recovered.inningsState.currentBowlerId).toBe(incrementalState.currentBowlerId);
      expect(recovered.inningsState.batters).toStrictEqual(incrementalState.batters);
      expect(recovered.inningsState.bowlers).toStrictEqual(incrementalState.bowlers);
    }
  });

  it('streams >1,000 balls cleanly across multiple batches without dropping or duplicating sequences', async () => {
    const matchId = newMatchId('stream');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Stream Audit', maxOvers: 2 });

    // Seed 1,250 valid contiguous deliveries across the match via bulk INSERT from a single cycle
    const match = await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } });
    const innings = await db.prisma.innings.findFirstOrThrow({
      where: { matchCycleId: match.currentCycleId!, inningsNumber: 1 },
    });
    const teamBPlayers = await db.prisma.player.findMany({
      where: { teamId: innings.bowlingTeamId },
      orderBy: { battingOrder: 'asc' },
    });
    const bowlerId = teamBPlayers[teamBPlayers.length - 1]!.id;
    const rows = Array.from({ length: 1_250 }, (_, i) => {
      const seq = BigInt(i + 1);
      return {
        matchId,
        matchCycleId: match.currentCycleId!,
        inningsId: innings.id,
        seq,
        inningsNumber: 1,
        overNumber: 1,
        legalBallInOver: 0,
        deliveryIndexInOver: i + 1,
        isLegal: false,
        batterId: innings.strikerId!,
        nonStrikerId: innings.nonStrikerId!,
        bowlerId,
        battingRuns: 0,
        extraType: 'WIDE' as const,
        extraRuns: 1,
        wideRuns: 1,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        totalRuns: 1,
        isBoundary: false,
        completedRuns: 0,
        isWicket: false,
        scoreRunsAfter: i + 1,
        scoreWicketsAfter: 0,
        legalBallsAfter: 0,
        eventCode: 'Wd',
        description: `0.0 Wide ${i + 1}`,
      };
    });
    await db.prisma.ballDelivery.createMany({ data: rows });
    await db.prisma.match.update({ where: { id: matchId }, data: { lastSeq: 1_250n } });

    const rateLimiter: AuthRateLimiter = createAuthRateLimiter({
      windowMs: 60_000,
      maxIpRequests: 100,
      maxLoginAccountRequests: 50,
      maxConcurrentAuthOps: 10,
    });
    const server: Server = createServer(
      createApp({
        prisma: db.prisma,
        env: {
          jwtSecret: 'stream-audit-test-jwt-secret-with-more-than-thirty-two-bytes',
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
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const memBefore = process.memoryUsage().heapUsed;
      const res = await fetch(`${baseUrl}/api/matches/${matchId}/balls?since=0`);
      expect(res.status).toBe(200);
      const text = await res.text();
      const memDeltaMb = Number(((process.memoryUsage().heapUsed - memBefore) / (1024 * 1024)).toFixed(2));
      const payload = JSON.parse(text) as { balls: Array<{ type: string; seq: number }> };
      expect(payload.balls).toHaveLength(1_250);
      expect(payload.balls[0]!.seq).toBe(1);
      expect(payload.balls[1_249]!.seq).toBe(1_250);
      expect(payload.balls.every((b, idx) => b.type === 'ball' && b.seq === idx + 1)).toBe(true);
      console.log(
        `[audit-stream] 1250 balls streamed: response=${(text.length / 1024).toFixed(1)} KB, heapDelta=${memDeltaMb} MB`,
      );
    } finally {
      rateLimiter.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
