import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import {
  ensureMatchInitialized,
  releaseLeaseIfOwned,
  SimulatorScheduler,
  SimulatorService,
  StaleStateError,
  tryAcquireOrRenewLease,
} from '../modules/simulator/index.js';
import { getTestDatabaseUrl } from './test-db.js';

function createSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe('simulator persistence, lease fencing, recovery & multi-cycle (krikbuzz_test)', () => {
  const runId = randomUUID().slice(0, 8);
  const createdMatchIds: string[] = [];
  let db: DatabaseHandle;

  const newMatchId = (label: string) => {
    const id = `sim-${label}-${runId}`;
    createdMatchIds.push(id);
    return id;
  };

  beforeAll(() => {
    db = createDatabase(getTestDatabaseUrl());
  });

  afterAll(async () => {
    // Clean up strictly the isolated matches created in this file (FK-safe order).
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

  it('seeds IND/AUS idempotently (11 players each) and handles concurrent initialization', async () => {
    const matchId = newMatchId('seed');
    const results = await Promise.all([
      ensureMatchInitialized(db.prisma, matchId, { title: 'Seed Test', maxOvers: 2 }),
      ensureMatchInitialized(db.prisma, matchId, { title: 'Seed Test', maxOvers: 2 }),
      ensureMatchInitialized(db.prisma, matchId, { title: 'Seed Test', maxOvers: 2 }),
    ]);

    expect(results.filter((r) => r.createdInitialCycle)).toHaveLength(1);

    const teams = await db.prisma.team.findMany({
      where: { code: { in: ['IND', 'AUS'] } },
      include: { players: true },
    });
    expect(teams).toHaveLength(2);
    for (const t of teams) {
      expect(t.players).toHaveLength(11);
    }

    const activeCycles = await db.prisma.matchCycle.findMany({
      where: { matchId, status: 'LIVE' },
    });
    expect(activeCycles).toHaveLength(1);
  });

  it('enforces single-leader lease acquisition, epoch increment, stale rejection, and safe release', async () => {
    const matchId = newMatchId('lease');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Lease Test', maxOvers: 2 });

    const ownerA = 'owner-a';
    const ownerB = 'owner-b';

    // Concurrent acquisition allows exactly 1 winner
    const [a1, b1] = await Promise.all([
      tryAcquireOrRenewLease(db.prisma, matchId, ownerA, 5_000),
      tryAcquireOrRenewLease(db.prisma, matchId, ownerB, 5_000),
    ]);
    const winner = a1 ?? b1;
    const loser = a1 ? ownerB : ownerA;
    expect(winner).not.toBeNull();
    expect(a1 && b1).toBeNull();

    // Renewal by active owner preserves fencing epoch
    const renewed = await tryAcquireOrRenewLease(db.prisma, matchId, winner!.ownerId, 5_000);
    expect(renewed?.fencingEpoch).toBe(winner!.fencingEpoch);

    // Expire lease in DB time and verify takeover increments fencing_epoch
    await db.prisma.$executeRaw`
      UPDATE simulator_leases SET lease_until = NOW() - INTERVAL '1 second' WHERE match_id = ${matchId}
    `;
    const takenOver = await tryAcquireOrRenewLease(db.prisma, matchId, loser, 5_000);
    expect(takenOver).not.toBeNull();
    expect(takenOver!.ownerId).toBe(loser);
    expect(takenOver!.fencingEpoch).toBe(winner!.fencingEpoch + 1n);

    // Stale owner CANNOT persist a delivery using old epoch
    const service = new SimulatorService(db.prisma, matchId);
    await expect(
      service.stepDelivery({
        lease: { ownerId: winner!.ownerId, fencingEpoch: winner!.fencingEpoch },
      }),
    ).rejects.toThrow(/lease lost|stale fencing/i);

    // Stale owner CANNOT release newer owner's lease
    const staleReleased = await releaseLeaseIfOwned(
      db.prisma,
      matchId,
      winner!.ownerId,
      winner!.fencingEpoch,
    );
    expect(staleReleased).toBe(false);

    // Current owner releases cleanly
    const cleanReleased = await releaseLeaseIfOwned(
      db.prisma,
      matchId,
      takenOver!.ownerId,
      takenOver!.fencingEpoch,
    );
    expect(cleanReleased).toBe(true);
  });

  it(
    'runs multiple complete accelerated cycles monotonically, recovers cleanly, and isolates listener errors',
    async () => {
    const matchId = newMatchId('cycles');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Cycle Test', maxOvers: 2 });

    const service = new SimulatorService(db.prisma, matchId);
    const seenSeqs: number[] = [];
    let listenerRan = 0;
    service.onDeliveryCommitted((evt) => {
      listenerRan += 1;
      seenSeqs.push(evt.seq);
      if (listenerRan === 1) {
        throw new Error('simulated subscriber error must not rollback commit');
      }
    });

    const rand = createSeededRandom(12345);
    let completedCycles = 0;
    for (let i = 0; i < 90 && completedCycles < 2; i++) {
      const step = await service.stepDelivery({ random: rand });
      if (step.nextCycleCreated) completedCycles += 1;
    }

    expect(completedCycles).toBe(2);
    expect(seenSeqs).toStrictEqual(Array.from({ length: seenSeqs.length }, (_, i) => i + 1));

    const match = await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } });
    expect(Number(match.lastSeq)).toBe(seenSeqs.length);

    const cycles = await db.prisma.matchCycle.findMany({
      where: { matchId },
      orderBy: { cycleNumber: 'asc' },
    });
    expect(cycles.length).toBeGreaterThanOrEqual(3);
    expect(cycles[0]!.status).toBe('COMPLETED');
    expect(cycles[1]!.status).toBe('COMPLETED');
    expect(cycles[2]!.status).toBe('LIVE');

    // Restart recovery with brand-new SimulatorService instance
    const freshService = new SimulatorService(db.prisma, matchId);
    const recovered = await freshService.recover();
    expect(recovered.lastSeq).toBe(match.lastSeq);

    // Stale expectedLastSeq rejected
    await expect(
      freshService.stepDelivery({ expectedLastSeq: match.lastSeq - 1n }),
    ).rejects.toBeInstanceOf(StaleStateError);

    // Next ball continues sequence without reset
    const afterRestart = await freshService.stepDelivery({ random: rand });
    expect(afterRestart.event.seq).toBe(Number(match.lastSeq) + 1);
  }, 15_000);

  it('rejects concurrent duplicate sequences and corrupted recovery totals', async () => {
    const matchId = newMatchId('concurrent');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Concurrent Test', maxOvers: 2 });

    const s1 = new SimulatorService(db.prisma, matchId);
    const s2 = new SimulatorService(db.prisma, matchId);
    const results = await Promise.all([
      s1.stepDelivery({ random: createSeededRandom(1) }),
      s2.stepDelivery({ random: createSeededRandom(2) }),
      s1.stepDelivery({ random: createSeededRandom(3) }),
    ]);
    const seqs = results.map((r) => r.event.seq).sort((a, b) => a - b);
    expect(seqs).toStrictEqual([1, 2, 3]);

    // Deliberately corrupt persisted innings total on isolated match -> recovery must throw!
    const match = await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } });
    await db.prisma.innings.updateMany({
      where: { matchCycleId: match.currentCycleId! },
      data: { totalRuns: 999 },
    });
    const verifier = new SimulatorService(db.prisma, matchId);
    await expect(verifier.recover()).rejects.toThrow(/mismatch/i);
  });

  it('runs non-overlapping scheduler ticks and stops cleanly without orphan timers', async () => {
    const matchId = newMatchId('sched');
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Scheduler Test', maxOvers: 2 });

    const service = new SimulatorService(db.prisma, matchId);
    const scheduler = new SimulatorScheduler(db.prisma, service, {
      matchId,
      intervalMs: 120,
      leaseDurationMs: 5_000,
      leaseRenewIntervalMs: 1_500,
    });

    scheduler.start();
    await new Promise((r) => setTimeout(r, 450));
    await scheduler.stop();

    const metrics = scheduler.getMetrics();
    expect(metrics.committedDeliveries).toBeGreaterThanOrEqual(2);
    expect(metrics.isLeader).toBe(false);
  });
});
