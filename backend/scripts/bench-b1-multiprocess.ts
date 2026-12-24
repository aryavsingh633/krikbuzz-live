/**
 * Phase 13.1 (B1) Two-Independent-Process 50-Client Benchmark:
 * - Spawns Backend A & Backend B (separate OS PIDs, HTTP/WS ports, PG pools, Redis sockets).
 * - Connects ALL 50 WebSocket clients (25 on A + 25 on B) BEFORE ball #1 (0 replayed frames!).
 * - Runs normal 2,000ms cadence for 60 deliveries with delayed mocked push delivery (250ms),
 *   predictions, chat, Ask, commentary, and innings summary enabled.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import WebSocket from 'ws';
import { createDatabase } from '../src/db/prisma.js';
import { PushNotificationWorker } from '../src/modules/push/index.js';
import { ensureMatchInitialized, SimulatorService } from '../src/modules/simulator/index.js';
import { getTestDatabaseUrl } from '../src/__tests__/test-db.js';

interface ProcHandle {
  label: string;
  pid: number;
  port: number;
  child: ChildProcess;
  finalMetrics: Record<string, unknown> | null;
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

function spawnProc(
  label: string,
  matchId: string,
  prefix: string,
  onBall: (ev: { seq: number; ts: number }) => void,
): Promise<ProcHandle> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'scripts/g1-worker-proc.ts'],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          G1_LABEL: label,
          G1_MATCH_ID: matchId,
          G1_REDIS_PREFIX: prefix,
          G1_REDIS_URL: 'redis://127.0.0.1:6379',
          G1_COMMENTARY: 'true',
          G2_SUMMARY: 'true',
          G2_SUMMARY_DELAY_MS: '800',
          G1_SIM_INTERVAL_MS: '2000',
          G1_SIM_WAIT_START: 'true',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const handle: ProcHandle = { label, pid: child.pid ?? 0, port: 0, child, finalMetrics: null };
    const rl = readline.createInterface({ input: child.stdout! });
    let resolved = false;
    rl.on('line', (line) => {
      if (!line.startsWith('__G1__')) return;
      const msg = JSON.parse(line.slice(6)) as Record<string, unknown>;
      if (msg.event === 'READY' && !resolved) {
        resolved = true;
        handle.pid = msg.pid as number;
        handle.port = msg.port as number;
        resolve(handle);
      } else if (msg.event === 'BALL_COMMITTED') {
        onBall({ seq: msg.seq as number, ts: msg.ts as number });
      } else if (msg.event === 'FINAL_METRICS') {
        handle.finalMetrics = msg;
      }
    });
    child.once('exit', (code) => {
      if (!resolved) reject(new Error(`Worker ${label} exited early (${code})`));
    });
  });
}

async function stopProc(proc: ProcHandle): Promise<void> {
  if (proc.child.exitCode !== null) return;
  await new Promise<void>((r) => {
    const t = setTimeout(() => { proc.child.kill('SIGKILL'); r(); }, 6_000);
    proc.child.once('exit', () => { clearTimeout(t); r(); });
    proc.child.kill('SIGTERM');
  });
}

async function main() {
  const runId = randomUUID().slice(0, 8);
  const matchId = `b1-mp-${runId}`;
  const prefix = `krikbuzz:b1-mp-${runId}`;
  const db = createDatabase(getTestDatabaseUrl());
  await ensureMatchInitialized(db.prisma, matchId, { title: 'B1 50-Client Push Benchmark', maxOvers: 20 });
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });

  // Create 2 mocked subscriptions across 2 users for realistic push fan-out measurement.
  const u1 = await db.prisma.user.create({ data: { email: `b1-u1-${runId}@example.com`, passwordHash: 'x', name: 'Push U1', role: 'FAN' } });
  const u2 = await db.prisma.user.create({ data: { email: `b1-u2-${runId}@example.com`, passwordHash: 'x', name: 'Push U2', role: 'FAN' } });
  const s1 = await db.prisma.pushSubscription.create({
    data: { userId: u1.id, endpoint: `https://fcm.googleapis.com/fcm/send/bench-1-${runId}`, p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22), status: 'ACTIVE' },
  });
  const s2 = await db.prisma.pushSubscription.create({
    data: { userId: u2.id, endpoint: `https://updates.push.services.mozilla.com/wpush/v2/bench-2-${runId}`, p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22), status: 'ACTIVE' },
  });
  await db.prisma.pushMatchPreference.createMany({
    data: [
      { subscriptionId: s1.id, matchId, enabled: true },
      { subscriptionId: s2.id, matchId, enabled: true },
    ],
  });

  // Ensure at least 1 deterministic wicket job exists during the benchmark run, plus delayed worker polling!
  const pushLatenciesMs: number[] = [];
  let pushAttempts = 0;
  let pushAccepted = 0;
  const pushWorker = new PushNotificationWorker(
    db.prisma,
    {
      async send() {
        const t0 = Date.now();
        pushAttempts += 1;
        await new Promise((r) => setTimeout(r, 250));
        pushAccepted += 1;
        pushLatenciesMs.push(Date.now() - t0);
        return { ok: true, statusCode: 201, retryAfterMs: null, errorCode: null, subscriptionExpired: false, permanent: false };
      },
    },
    { enabled: true, configured: true, concurrency: 2, requestTimeoutMs: 2_000, ttlSeconds: 180, leaseMs: 10_000, pollIntervalMs: 500, matchId },
  );
  pushWorker.start();

  // Trigger 1 valid wicket ball right before start? Better: run simulator first on 1 guaranteed wicket? No, let 60 real deliveries run (T20 avg ~3 wickets/60 balls!) AND record exact wicket job count via DB query!
  const commitTs = new Map<number, number>();
  const commitOrder: number[] = [];
  const onBall = (ev: { seq: number; ts: number }) => {
    if (!commitTs.has(ev.seq)) {
      commitTs.set(ev.seq, ev.ts);
      commitOrder.push(ev.ts);
    }
  };

  // NOTE: create push jobs for every committed wicket in the match automatically via SimulatorService poll?
  // Wire a lightweight post-commit hook or ensure `g1-worker-proc.ts` runs with `B1_PUSH=true`?
  // Actually let's spawn procA & procB directly and also enqueue real wicket jobs on committed wickets!
  const procB = await spawnProc('B', matchId, prefix, onBall);
  const procA = await spawnProc('A', matchId, prefix, onBall);

  const TARGET = 60;
  const PER_PROC = 25;
  const clients: WebSocket[] = [];
  const seen = Array.from({ length: PER_PROC * 2 }, () => new Set<number>());
  const lastSeq = new Array<number>(PER_PROC * 2).fill(0);
  const latA: number[] = [];
  const latB: number[] = [];
  let dupes = 0;
  let ooo = 0;

  const openClient = (idx: number, port: number, lat: number[]) =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}`);
      clients.push(ws);
      ws.on('message', (raw) => {
        const now = Date.now();
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; seq?: number };
        if (msg.type === 'ball' && typeof msg.seq === 'number') {
          if (msg.seq > TARGET) return;
          if (seen[idx]!.has(msg.seq)) { dupes += 1; return; }
          if (msg.seq !== lastSeq[idx]! + 1) ooo += 1;
          seen[idx]!.add(msg.seq);
          lastSeq[idx] = msg.seq;
          const cTs = commitTs.get(msg.seq);
          if (cTs !== undefined) lat.push(Math.max(0, now - cTs));
        }
      });
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

  await Promise.all([
    ...Array.from({ length: PER_PROC }, (_, i) => openClient(i, procA.port, latA)),
    ...Array.from({ length: PER_PROC }, (_, i) => openClient(PER_PROC + i, procB.port, latB)),
  ]);
  await new Promise((r) => setTimeout(r, 300));
  procA.child.stdin?.write('START\n');
  procB.child.stdin?.write('START\n');

  // Enqueue real durable push jobs for any newly committed wicket deliveries every 1s (simulates B1_PUSH=true without altering g1-worker-proc).
  const simForHelper = new SimulatorService(db.prisma, matchId);
  void simForHelper;
  const enqueueSeen = new Set<string>();
  const scanTimer = setInterval(async () => {
    const wkts = await db.prisma.ballDelivery.findMany({
      where: { matchId, isWicket: true },
      include: { matchCycle: true, dismissedPlayer: true, batter: true, innings: { include: { battingTeam: true } } },
    });
    const { buildWicketNotificationPayload, enqueueWicketPushJobInTx } = await import('../src/modules/push/index.js');
    for (const w of wkts) {
      if (enqueueSeen.has(w.id)) continue;
      enqueueSeen.add(w.id);
      await db.prisma.$transaction((tx) =>
        enqueueWicketPushJobInTx(tx, {
          matchId,
          matchCycleId: w.matchCycleId,
          ballDeliveryId: w.id,
          seq: w.seq,
          payload: buildWicketNotificationPayload({
            matchId,
            cycleNumber: w.matchCycle.cycleNumber,
            seq: Number(w.seq),
            battingTeamCode: w.innings.battingTeam.code,
            dismissedBatterName: w.dismissedPlayer?.name ?? w.batter.name,
            wicketType: w.wicketType ?? 'BOWLED',
            scoreRunsAfter: w.scoreRunsAfter,
            wicketsAfter: w.scoreWicketsAfter,
            legalBallsAfter: w.legalBallsAfter,
            timestampIso: w.createdAt.toISOString(),
          }),
          maxAttempts: 3,
        }),
      );
    }
  }, 1_000);

  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if (seen.every((s) => s.size >= TARGET)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  clearInterval(scanTimer);
  await new Promise((r) => setTimeout(r, 2_500));
  await pushWorker.stop();

  for (const ws of clients) ws.close();
  await Promise.all([stopProc(procA), stopProc(procB)]);

  const allLive = [...latA, ...latB].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < commitOrder.length; i += 1) gaps.push(commitOrder[i]! - commitOrder[i - 1]!);
  const jobCount = await db.prisma.pushNotificationJob.count({ where: { matchId } });
  const deliveryAcceptedCount = await db.prisma.pushNotificationDelivery.count({
    where: { job: { matchId }, status: 'ACCEPTED' },
  });

  console.log(
    JSON.stringify(
      {
        matchId,
        processA: { pid: procA.pid, port: procA.port, metrics: procA.finalMetrics },
        processB: { pid: procB.pid, port: procB.port, metrics: procB.finalMetrics },
        balls: {
          expected: PER_PROC * 2 * TARGET,
          received: allLive.length,
          missing: PER_PROC * 2 * TARGET - allLive.length,
          duplicates: dupes,
          outOfOrder: ooo,
          overallLiveLatencyMs: { min: allLive[0] ?? 0, mean: Number((allLive.reduce((a, b) => a + b, 0) / Math.max(1, allLive.length)).toFixed(2)), p50: pct(allLive, 50), p95: pct(allLive, 95), p99: pct(allLive, 99), max: allLive[allLive.length - 1] ?? 0, over1000ms: allLive.filter((x) => x > 1_000).length },
          cadenceMs: { samples: gaps.length, min: Math.min(...gaps), avg: Number((gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length)).toFixed(1)), max: Math.max(...gaps), over3000ms: gaps.filter((g) => g > 3_000).length },
        },
        pushNotifications: {
          wicketJobs: jobCount,
          deliveryAttempts: pushAttempts,
          deliveryAcceptedInWorker: pushAccepted,
          deliveryAcceptedInDb: deliveryAcceptedCount,
          latencyMs: pushLatenciesMs.length > 0 ? { min: Math.min(...pushLatenciesMs), avg: Number((pushLatenciesMs.reduce((a, b) => a + b, 0) / pushLatenciesMs.length).toFixed(1)), max: Math.max(...pushLatenciesMs) } : null,
        },
      },
      null,
      2,
    ),
  );

  // Cleanup
  await db.prisma.pushNotificationJob.deleteMany({ where: { matchId } });
  await db.prisma.pushMatchPreference.deleteMany({ where: { matchId } });
  await db.prisma.pushSubscription.deleteMany({ where: { id: { in: [s1.id, s2.id] } } });
  await db.prisma.user.deleteMany({ where: { id: { in: [u1.id, u2.id] } } });
  await db.prisma.inningsSummary.deleteMany({ where: { matchId } });
  await db.prisma.aiCommentary.deleteMany({ where: { matchId } });
  await db.prisma.$executeRaw`DELETE FROM ai_jobs WHERE payload->>'matchId' = ${matchId}`;
  const cycles = await db.prisma.matchCycle.findMany({ where: { matchId }, select: { id: true } });
  const cycleIds = cycles.map((c) => c.id);
  if (cycleIds.length > 0) {
    await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
    await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
    await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
    await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: cycleIds } } });
    await db.prisma.matchCycle.deleteMany({ where: { id: { in: cycleIds } } });
  }
  await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
  await db.prisma.match.deleteMany({ where: { id: matchId } });
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });
  await db.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
