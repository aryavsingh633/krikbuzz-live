/**
 * Reusable Phase 10 Simulator Soak Test (isolated krikbuzz_test, 0 clients connected).
 * Default duration is 30 minutes at normal 2,000ms cadence:
 *   npm --workspace=backend exec tsx scripts/soak-phase10.ts --minutes=30
 * Short verification run:
 *   npm --workspace=backend exec tsx scripts/soak-phase10.ts --minutes=2
 */
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/db/prisma.js';
import { ensureMatchInitialized, SimulatorScheduler, SimulatorService } from '../src/modules/simulator/index.js';
import { getTestDatabaseUrl } from '../src/__tests__/test-db.js';

function getMinutesArg(): number {
  const hit = process.argv.find((a) => a.startsWith('--minutes='));
  if (!hit) return 30;
  const n = Number(hit.slice('--minutes='.length));
  return Number.isFinite(n) && n > 0 ? n : 30;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

async function main() {
  const minutes = getMinutesArg();
  const durationMs = Math.round(minutes * 60_000);
  const matchId = `soak-p10-${randomUUID().slice(0, 8)}`;

  const db = createDatabase(getTestDatabaseUrl());
  await ensureMatchInitialized(db.prisma, matchId, { title: `Soak ${minutes}m`, maxOvers: 20 });
  const simService = new SimulatorService(db.prisma, matchId, {
    enabled: false,
    maxAttempts: 3,
    maxPendingBacklog: 200,
  });
  await simService.recover();

  const dbSizeBeforeRows = await db.prisma.$queryRaw<Array<{ bytes: bigint }>>`
    SELECT pg_database_size(current_database()) AS bytes
  `;
  const cpuStart = process.cpuUsage();
  const rssStartMb = process.memoryUsage().rss / (1024 * 1024);

  const seqs: number[] = [];
  const timestamps: number[] = [];
  const unsub = simService.onDeliveryCommitted((ev) => {
    seqs.push(ev.seq);
    timestamps.push(Date.now());
  });

  const scheduler = new SimulatorScheduler(db.prisma, simService, {
    matchId,
    intervalMs: 2_000,
    leaseDurationMs: 10_000,
    leaseRenewIntervalMs: 3_000,
  });
  scheduler.start();

  await new Promise((r) => setTimeout(r, durationMs));
  await scheduler.stop();
  unsub();

  const cpuDiff = process.cpuUsage(cpuStart);
  const rssEndMb = process.memoryUsage().rss / (1024 * 1024);
  const dbSizeAfterRows = await db.prisma.$queryRaw<Array<{ bytes: bigint }>>`
    SELECT pg_database_size(current_database()) AS bytes
  `;

  let gapsCount = 0;
  let duplicatesCount = 0;
  const seen = new Set<number>();
  for (let i = 0; i < seqs.length; i += 1) {
    if (seen.has(seqs[i]!)) duplicatesCount += 1;
    seen.add(seqs[i]!);
    if (i > 0 && seqs[i]! !== seqs[i - 1]! + 1) gapsCount += 1;
  }

  const intervals: number[] = [];
  for (let i = 1; i < timestamps.length; i += 1) {
    intervals.push(timestamps[i]! - timestamps[i - 1]!);
  }
  const sorted = [...intervals].sort((a, b) => a - b);
  const cyclesCompleted = await db.prisma.matchCycle.count({
    where: { matchId, status: 'COMPLETED' },
  });
  const pendingAiJobs = await db.prisma.aiJob.count({ where: { status: 'PENDING' } });

  console.log(
    JSON.stringify(
      {
        matchId,
        durationMinutes: minutes,
        totalCommittedBalls: seqs.length,
        intervalsMs: {
          min: sorted[0] ?? null,
          avg: sorted.length > 0 ? Number((intervals.reduce((a, b) => a + b, 0) / intervals.length).toFixed(1)) : null,
          p95: percentile(sorted, 95),
          p99: percentile(sorted, 99),
          max: sorted[sorted.length - 1] ?? null,
          over3000ms: sorted.filter((x) => x > 3_000).length,
        },
        sequenceGaps: gapsCount,
        duplicateSequences: duplicatesCount,
        cyclesCompleted,
        pendingAiJobs,
        cpuMs: {
          user: Number((cpuDiff.user / 1000).toFixed(1)),
          system: Number((cpuDiff.system / 1000).toFixed(1)),
        },
        memoryRssMb: {
          start: Number(rssStartMb.toFixed(2)),
          end: Number(rssEndMb.toFixed(2)),
        },
        dbGrowthBytes: Number((dbSizeAfterRows[0]?.bytes ?? 0n) - (dbSizeBeforeRows[0]?.bytes ?? 0n)),
      },
      null,
      2,
    ),
  );

  // Cleanup synthetic soak match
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
