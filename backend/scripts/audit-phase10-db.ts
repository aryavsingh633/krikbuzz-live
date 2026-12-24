/**
 * Phase 10 Database Performance & Settlement Benchmark (isolated krikbuzz_test).
 * - Measures table/index storage via pg_total_relation_size().
 * - Runs EXPLAIN (ANALYZE, BUFFERS) on all 9 critical query paths against seeded test data.
 * - Benchmarks atomic prediction settlement for 100 and 1,000 predictions using actual
 *   eligible upcoming innings/over values.
 *
 * Run: npm --workspace=backend exec tsx scripts/audit-phase10-db.ts
 */
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/db/prisma.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { createLeaderboardService } from '../src/modules/leaderboard/index.js';
import { createPredictionsService } from '../src/modules/predictions/index.js';
import { ensureMatchInitialized, SimulatorService } from '../src/modules/simulator/index.js';
import { getTestDatabaseUrl } from '../src/__tests__/test-db.js';

async function explainQuery(
  prisma: ReturnType<typeof createDatabase>['prisma'],
  label: string,
  sql: string,
) {
  const rows = await prisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${sql}`,
  );
  const lines = rows.map((r) => r['QUERY PLAN']);
  const execLine = lines.find((l) => l.startsWith('Execution Time:')) ?? 'n/a';
  const planLine = lines.find((l) => l.startsWith('Planning Time:')) ?? 'n/a';
  const topNodes = lines
    .filter((l) => /Seq Scan|Index Scan|Index Only Scan|Bitmap Heap Scan|Hash Join|Nested Loop/.test(l))
    .slice(0, 4)
    .map((l) => l.trim());
  return { label, planTime: planLine.replace('Planning Time: ', ''), execTime: execLine.replace('Execution Time: ', ''), topNodes };
}

async function cleanupMatch(prisma: ReturnType<typeof createDatabase>['prisma'], matchId: string, userIds: string[]) {
  await prisma.chatMessage.deleteMany({ where: { matchId } });
  await prisma.prediction.deleteMany({ where: { matchId } });
  await prisma.aiCommentary.deleteMany({ where: { matchId } });
  await prisma.$executeRaw`DELETE FROM ai_jobs WHERE payload->>'matchId' = ${matchId}`;
  const cycles = await prisma.matchCycle.findMany({ where: { matchId }, select: { id: true } });
  const cycleIds = cycles.map((c) => c.id);
  if (cycleIds.length > 0) {
    await prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
    await prisma.ballDelivery.deleteMany({ where: { matchId } });
    await prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
    await prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
    await prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
  } else {
    await prisma.ballDelivery.deleteMany({ where: { matchId } });
  }
  await prisma.simulatorLease.deleteMany({ where: { matchId } });
  await prisma.match.deleteMany({ where: { id: matchId } });
  if (userIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }
}

async function runSettlementBench(
  prisma: ReturnType<typeof createDatabase>['prisma'],
  fanCount: number,
  sharedHash: string,
) {
  const matchId = `p10-settle-${fanCount}-${randomUUID().slice(0, 8)}`;
  const userIds: string[] = [];
  await ensureMatchInitialized(prisma, matchId, { title: `Settlement ${fanCount} Bench`, maxOvers: 20 });
  const sim = new SimulatorService(prisma, matchId);
  await sim.recover();

  // Advance 1 delivery so Over 1 is active and Over 2 is the real eligible window.
  await sim.stepDelivery();
  const predService = createPredictionsService(prisma);
  const lbService = createLeaderboardService(prisma);

  const usersData = Array.from({ length: fanCount }, (_, i) => {
    const id = randomUUID();
    userIds.push(id);
    return {
      id,
      email: `p10-s${fanCount}-${i}-${randomUUID().slice(0, 6)}@example.com`,
      passwordHash: sharedHash,
      name: `Bench Fan ${i + 1}`,
      role: 'FAN' as const,
    };
  });
  await prisma.user.createMany({ data: usersData });

  const myState = await predService.getMyPredictions(matchId, userIds[0]!, 5);
  const eligible = myState.eligible;
  if (!eligible) {
    await cleanupMatch(prisma, matchId, userIds);
    throw new Error(`No eligible over found for settlement bench ${fanCount}`);
  }

  const cycleRow = await prisma.matchCycle.findFirstOrThrow({
    where: { matchId, cycleNumber: eligible.cycleNumber },
    select: { id: true },
  });
  const buckets = ['BUCKET_0_5', 'BUCKET_6_10', 'BUCKET_11P'] as const;
  await prisma.prediction.createMany({
    data: userIds.map((uid, idx) => ({
      matchId,
      matchCycleId: cycleRow.id,
      userId: uid,
      inningsNumber: eligible.innings,
      overNumber: eligible.over,
      bucket: buckets[idx % buckets.length]!,
      status: 'PENDING',
    })),
  });

  // Step through end of Over 1 so Over 2 begins, then step through Over 2 and measure the
  // exact delivery commit that settles all `fanCount` predictions atomically!
  let settleTxMs = 0;
  for (let i = 0; i < 40; i += 1) {
    const t0 = performance.now();
    await sim.stepDelivery();
    const dt = performance.now() - t0;
    const pendingLeft = await prisma.prediction.count({
      where: { matchId, status: 'PENDING' },
    });
    if (pendingLeft === 0) {
      settleTxMs = Number(dt.toFixed(2));
      break;
    }
  }

  const lbT0 = performance.now();
  const lb = await lbService.getLeaderboard({ matchId, scope: 'all', limit: 50, offset: 0 });
  const lbQueryMs = Number((performance.now() - lbT0).toFixed(2));
  const settledCount = await prisma.prediction.count({ where: { matchId, status: 'SETTLED' } });

  return {
    matchId,
    fanCount,
    eligibleTarget: eligible,
    settledCount,
    settleDeliveryTxMs: settleTxMs,
    leaderboardQueryMs: lbQueryMs,
    leaderboardTotal: lb.total,
    userIds,
    cycleId: cycleRow.id,
  };
}

async function main() {
  const db = createDatabase(getTestDatabaseUrl());
  const sharedHash = await hashPassword('BenchPassword123!', 4);

  // 1. Storage sizes before benchmark
  const sizes = await db.prisma.$queryRaw<
    Array<{ table_name: string; row_estimate: bigint; total_bytes: bigint; total_pretty: string }>
  >`
    SELECT
      relname AS table_name,
      n_live_tup::bigint AS row_estimate,
      pg_total_relation_size(relid) AS total_bytes,
      pg_size_pretty(pg_total_relation_size(relid)) AS total_pretty
    FROM pg_stat_user_tables
    WHERE schemaname = 'public'
    ORDER BY pg_total_relation_size(relid) DESC
  `;

  // 2. Run 100 and 1,000 prediction settlement benchmarks
  const bench100 = await runSettlementBench(db.prisma, 100, sharedHash);
  const bench1000 = await runSettlementBench(db.prisma, 1_000, sharedHash);

  // Grab an innings ID & latest seq from bench1000 for representative EXPLAIN ANALYZE queries
  const innRow = await db.prisma.innings.findFirstOrThrow({
    where: { matchCycleId: bench1000.cycleId },
    select: { id: true },
  });
  const sampleMatchId = bench1000.matchId;

  // 3. EXPLAIN ANALYZE across all 9 query paths
  const safeMatchLiteral = sampleMatchId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeCycleLiteral = bench1000.cycleId.replace(/[^a-fA-F0-9-]/g, '');
  const safeInnLiteral = innRow.id.replace(/[^a-fA-F0-9-]/g, '');

  const explains = [
    await explainQuery(
      db.prisma,
      'Match Snapshot (GET /api/matches)',
      `SELECT m.id, m.last_seq, mc.cycle_number, i.total_runs, i.wickets, i.legal_balls
       FROM matches m
       LEFT JOIN match_cycles mc ON mc.id = m.current_cycle_id
       LEFT JOIN innings i ON i.match_cycle_id = mc.id AND i.innings_number = mc.current_innings_number
       ORDER BY m.created_at ASC`,
    ),
    await explainQuery(
      db.prisma,
      'Ball History / WS Replay (match_id, seq > N)',
      `SELECT seq, event_code, description FROM ball_deliveries
       WHERE match_id = '${safeMatchLiteral}' AND seq > 0 ORDER BY seq ASC LIMIT 500`,
    ),
    await explainQuery(
      db.prisma,
      'Scorecard Deliveries (match_cycle_id)',
      `SELECT b.seq, b.innings_id, b.batting_runs, b.is_wicket
       FROM ball_deliveries b WHERE b.match_cycle_id = '${safeCycleLiteral}'::uuid ORDER BY b.seq ASC`,
    ),
    await explainQuery(
      db.prisma,
      'Prediction Settlement Lookup',
      `SELECT id, user_id, bucket FROM predictions
       WHERE match_cycle_id = '${safeCycleLiteral}'::uuid AND innings_number = 1 AND over_number = 2 AND status = 'PENDING'`,
    ),
    await explainQuery(
      db.prisma,
      'Leaderboard Aggregation (all cycles)',
      `SELECT p.user_id, SUM(COALESCE(p.points_awarded, 0)) AS points, COUNT(*) AS settled
       FROM predictions p WHERE p.match_id = '${safeMatchLiteral}' AND p.status = 'SETTLED'
       GROUP BY p.user_id ORDER BY points DESC LIMIT 50`,
    ),
    await explainQuery(
      db.prisma,
      'Chat History (match_id, created_at DESC)',
      `SELECT cm.id, cm.text, cm.created_at FROM chat_messages cm
       WHERE cm.match_id = '${safeMatchLiteral}' AND cm.moderation_status = 'APPROVED'
       ORDER BY cm.created_at DESC, cm.id DESC LIMIT 50`,
    ),
    await explainQuery(
      db.prisma,
      'Commentary Recovery (match_id, seq > N)',
      `SELECT seq, text, created_at FROM ai_commentary
       WHERE match_id = '${safeMatchLiteral}' AND seq > 0 ORDER BY seq ASC LIMIT 200`,
    ),
    await explainQuery(
      db.prisma,
      'AI Job Queue Claim (PENDING)',
      `SELECT id, dedupe_key, attempts FROM ai_jobs
       WHERE status = 'PENDING' AND job_type = 'COMMENTARY' AND run_after <= NOW()
       ORDER BY created_at ASC LIMIT 5 FOR UPDATE SKIP LOCKED`,
    ),
    await explainQuery(
      db.prisma,
      'Ask Stats (innings_id)',
      `SELECT batter_id, bowler_id, batting_runs, is_wicket FROM ball_deliveries
       WHERE innings_id = '${safeInnLiteral}'::uuid ORDER BY seq ASC`,
    ),
  ];

  // 4. Clean up synthetic matches and benchmark users
  await cleanupMatch(db.prisma, bench100.matchId, bench100.userIds);
  await cleanupMatch(db.prisma, bench1000.matchId, bench1000.userIds);

  console.log(
    JSON.stringify(
      {
        storageSizes: sizes.map((s) => ({
          table: s.table_name,
          rowsEstimate: Number(s.row_estimate),
          totalPretty: s.total_pretty,
        })),
        settlement100: {
          eligibleTarget: bench100.eligibleTarget,
          settledCount: bench100.settledCount,
          settleDeliveryTxMs: bench100.settleDeliveryTxMs,
          leaderboardQueryMs: bench100.leaderboardQueryMs,
        },
        settlement1000: {
          eligibleTarget: bench1000.eligibleTarget,
          settledCount: bench1000.settledCount,
          settleDeliveryTxMs: bench1000.settleDeliveryTxMs,
          leaderboardQueryMs: bench1000.leaderboardQueryMs,
        },
        explainAnalyze: explains,
      },
      null,
      2,
    ),
  );

  await db.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
