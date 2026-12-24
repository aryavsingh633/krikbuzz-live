/**
 * Phase 12.2 (G2) Two-Independent-Process 50-Client Benchmark:
 * - Spawns Backend A and Backend B (separate OS PIDs, HTTP/WS ports, PG pools, Redis sockets).
 * - Connects ALL 50 WebSocket clients (25 on A + 25 on B) BEFORE starting the simulator so
 *   all 60 deliveries are measured purely as live fan-out (zero pre-connect replay pollution).
 * - Uses 4-over mini-T20 format so at least 2 innings complete during the 60-delivery run,
 *   triggering automatic delayed (1,500ms mocked AI) innings summaries while balls keep flowing.
 * - Measures live ball latency, summary generation latency, summary WS fan-out latency,
 *   cadence, AI counts, durable quota ledger rows, CPU, and RSS.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import WebSocket from 'ws';
import { createDatabase } from '../src/db/prisma.js';
import { ensureMatchInitialized } from '../src/modules/simulator/index.js';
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
  disableScheduler: boolean,
  onBall: (ev: { seq: number; ts: number; inningsCompleted: boolean; cycleNumber: number; inningsNumber: number }) => void,
  onSummary: (ev: { summaryId: string; cycleNumber: number; inningsNumber: number; terminalSeq: number; ts: number }) => void,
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
          G2_SUMMARY_DELAY_MS: '1500',
          G1_SIM_INTERVAL_MS: '2000',
          G1_DISABLE_SCHEDULER: disableScheduler ? 'true' : 'false',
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
        onBall({
          seq: msg.seq as number,
          ts: msg.ts as number,
          inningsCompleted: Boolean(msg.inningsCompleted),
          cycleNumber: msg.cycleNumber as number,
          inningsNumber: msg.inningsNumber as number,
        });
      } else if (msg.event === 'SUMMARY_COMMITTED') {
        onSummary({
          summaryId: msg.summaryId as string,
          cycleNumber: msg.cycleNumber as number,
          inningsNumber: msg.inningsNumber as number,
          terminalSeq: msg.terminalSeq as number,
          ts: msg.ts as number,
        });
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
  const matchId = `g2-mp-${runId}`;
  const prefix = `krikbuzz:g2-mp-${runId}`;
  const db = createDatabase(getTestDatabaseUrl());
  await ensureMatchInitialized(db.prisma, matchId, { title: 'G2 50-Client Benchmark', maxOvers: 4 });
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });

  const commitTs = new Map<number, number>();
  const commitOrder: number[] = [];
  const inningsEndTs = new Map<string, number>();
  const summaryCommittedTs = new Map<string, { ts: number; terminalSeq: number }>();

  const onBall = (ev: { seq: number; ts: number; inningsCompleted: boolean; cycleNumber: number; inningsNumber: number }) => {
    if (!commitTs.has(ev.seq)) {
      commitTs.set(ev.seq, ev.ts);
      commitOrder.push(ev.ts);
    }
    if (ev.inningsCompleted) {
      inningsEndTs.set(`${ev.cycleNumber}:${ev.inningsNumber}`, ev.ts);
    }
  };
  const onSummary = (ev: { summaryId: string; cycleNumber: number; inningsNumber: number; terminalSeq: number; ts: number }) => {
    if (!summaryCommittedTs.has(ev.summaryId)) {
      summaryCommittedTs.set(ev.summaryId, { ts: ev.ts, terminalSeq: ev.terminalSeq });
    }
  };

  // Start B and A with schedulers waiting for "START\n" so ZERO balls fire before all 50 WS sockets open!
  const procB = await spawnProc('B', matchId, prefix, false, onBall, onSummary);
  const procA = await spawnProc('A', matchId, prefix, false, onBall, onSummary);

  // Connect ALL 50 WebSocket clients BEFORE any delivery commits -> pure live measurement!
  const TARGET = 60;
  const PER_PROC = 25;
  const clients: WebSocket[] = [];
  const seen = Array.from({ length: PER_PROC * 2 }, () => new Set<number>());
  const lastSeq = new Array<number>(PER_PROC * 2).fill(0);
  const liveLatA: number[] = [];
  const liveLatB: number[] = [];
  const summaryFanoutLat: number[] = [];
  const summaryHitsByClient = Array.from({ length: PER_PROC * 2 }, () => new Set<string>());
  let dupes = 0;
  let ooo = 0;

  const openClient = (idx: number, port: number, latArr: number[]) =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}`);
      clients.push(ws);
      ws.on('message', (raw) => {
        const now = Date.now();
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; seq?: number; summary?: { id: string } };
        if (msg.type === 'ball' && typeof msg.seq === 'number') {
          if (msg.seq > TARGET) return;
          if (seen[idx]!.has(msg.seq)) { dupes += 1; return; }
          if (msg.seq !== lastSeq[idx]! + 1) ooo += 1;
          seen[idx]!.add(msg.seq);
          lastSeq[idx] = msg.seq;
          const cTs = commitTs.get(msg.seq);
          if (cTs !== undefined) latArr.push(Math.max(0, now - cTs));
        } else if (msg.type === 'innings.summary' && msg.summary?.id) {
          if (!summaryHitsByClient[idx]!.has(msg.summary.id)) {
            summaryHitsByClient[idx]!.add(msg.summary.id);
            const sMeta = summaryCommittedTs.get(msg.summary.id);
            if (sMeta) summaryFanoutLat.push(Math.max(0, now - sMeta.ts));
          }
        }
      });
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

  await Promise.all([
    ...Array.from({ length: PER_PROC }, (_, i) => openClient(i, procA.port, liveLatA)),
    ...Array.from({ length: PER_PROC }, (_, i) => openClient(PER_PROC + i, procB.port, liveLatB)),
  ]);

  // Wait briefly for all 50 `connected` frames, then start REAL SimulatorSchedulers on A & B!
  await new Promise((r) => setTimeout(r, 300));
  procA.child.stdin?.write('START\n');
  procB.child.stdin?.write('START\n');

  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if (seen.every((s) => s.size >= TARGET)) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  // Wait up to 6s for delayed mocked summary worker to finish & fan out.
  await new Promise((r) => setTimeout(r, 6_000));

  for (const ws of clients) ws.close();
  await Promise.all([stopProc(procA), stopProc(procB)]);

  const persistedSummaries = await db.prisma.inningsSummary.findMany({
    where: { matchId },
    orderBy: [{ terminalSeq: 'asc' }],
  });
  const usageRows = await db.prisma.aiUsageEvent.groupBy({
    by: ['feature', 'outcome'],
    _count: { _all: true },
  });

  const allLive = [...liveLatA, ...liveLatB].sort((a, b) => a - b);
  const sA = [...liveLatA].sort((a, b) => a - b);
  const sB = [...liveLatB].sort((a, b) => a - b);
  const fanoutSorted = [...summaryFanoutLat].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < commitOrder.length; i += 1) {
    gaps.push(commitOrder[i]! - commitOrder[i - 1]!);
  }
  const summaryGenLatMs: number[] = [];
  for (const s of persistedSummaries) {
    const endKey = `${s.snapshot && (s.snapshot as { cycleNumber: number }).cycleNumber}:${s.inningsNumber}`;
    const startTs = inningsEndTs.get(endKey);
    if (startTs) {
      summaryGenLatMs.push(Math.max(0, s.generatedAt.getTime() - startTs));
    }
  }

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
          instanceALatencyMs: { mean: Number((liveLatA.reduce((a, b) => a + b, 0) / Math.max(1, liveLatA.length)).toFixed(2)), p95: pct(sA, 95), max: sA[sA.length - 1] ?? 0 },
          instanceBLatencyMs: { mean: Number((liveLatB.reduce((a, b) => a + b, 0) / Math.max(1, liveLatB.length)).toFixed(2)), p95: pct(sB, 95), max: sB[sB.length - 1] ?? 0 },
          overallLiveLatencyMs: { min: allLive[0] ?? 0, mean: Number((allLive.reduce((a, b) => a + b, 0) / Math.max(1, allLive.length)).toFixed(2)), p50: pct(allLive, 50), p95: pct(allLive, 95), p99: pct(allLive, 99), max: allLive[allLive.length - 1] ?? 0, over1000ms: allLive.filter((x) => x > 1_000).length },
          cadenceMs: { samples: gaps.length, min: Math.min(...gaps), avg: Number((gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length)).toFixed(1)), max: Math.max(...gaps), over3000ms: gaps.filter((g) => g > 3_000).length },
        },
        inningsSummaries: {
          persistedCount: persistedSummaries.length,
          allHaveThreeHighlights: persistedSummaries.every((s) => Array.isArray(s.highlights) && s.highlights.length === 3),
          generationLatencyMs: summaryGenLatMs,
          expectedFanoutMsgs: PER_PROC * 2 * persistedSummaries.length,
          receivedFanoutMsgs: summaryFanoutLat.length,
          fanoutLatencyMs: { min: fanoutSorted[0] ?? 0, p50: pct(fanoutSorted, 50), p95: pct(fanoutSorted, 95), max: fanoutSorted[fanoutSorted.length - 1] ?? 0 },
        },
        durableAiUsage: usageRows.map((u) => ({ feature: u.feature, outcome: u.outcome, count: u._count._all })),
      },
      null,
      2,
    ),
  );

  // Cleanup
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
