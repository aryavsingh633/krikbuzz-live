/**
 * Final G1 Audit Harness — spawns TWO genuinely independent OS backend processes
 * (separate PIDs, HTTP/WS ports, PostgreSQL pools, Redis connections, WS hubs, schedulers):
 *   1. Official 50-client (25 on A + 25 on B) × 60 deliveries benchmark at 2s cadence
 *      with concurrent predictions, chat, Ask, and mocked commentary.
 *   2. Actual leader process failover (SIGTERM leader -> measure takeover -> reconnect client).
 *   3. Actual Redis outage & recovery (docker stop/start krikbuzz-redis while both processes run).
 *
 * Run: npm --workspace=backend exec tsx scripts/audit-g1-multiprocess.ts
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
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
  latestMetrics: Record<string, unknown> | null;
  finalMetrics: Record<string, unknown> | null;
  committedSeqs: number[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

function spawnBackend(
  label: string,
  matchId: string,
  redisPrefix: string,
  onBall: (seq: number, ts: number, label: string, pid: number) => void,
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
          G1_REDIS_PREFIX: redisPrefix,
          G1_REDIS_URL: 'redis://127.0.0.1:6379',
          G1_COMMENTARY: 'true',
          G1_SIM_INTERVAL_MS: '2000',
          G1_LEASE_MS: '4000',
          G1_LEASE_RENEW_MS: '1200',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const handle: ProcHandle = {
      label,
      pid: child.pid ?? 0,
      port: 0,
      child,
      latestMetrics: null,
      finalMetrics: null,
      committedSeqs: [],
    };
    const rl = readline.createInterface({ input: child.stdout! });
    let resolved = false;
    rl.on('line', (line) => {
      if (!line.startsWith('__G1__')) return;
      const msg = JSON.parse(line.slice(6)) as Record<string, unknown>;
      if (msg.event === 'READY' && !resolved) {
        resolved = true;
        handle.port = msg.port as number;
        handle.pid = msg.pid as number;
        resolve(handle);
      } else if (msg.event === 'BALL_COMMITTED') {
        handle.committedSeqs.push(msg.seq as number);
        onBall(msg.seq as number, msg.ts as number, label, msg.pid as number);
      } else if (msg.event === 'METRICS') {
        handle.latestMetrics = msg;
      } else if (msg.event === 'FINAL_METRICS') {
        handle.finalMetrics = msg;
      }
    });
    child.on('error', (err) => {
      if (!resolved) reject(err);
    });
    child.on('exit', (code) => {
      if (!resolved) reject(new Error(`Worker ${label} exited early with code ${code}`));
    });
  });
}

async function stopProc(proc: ProcHandle): Promise<void> {
  if (proc.child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      proc.child.kill('SIGKILL');
      resolve();
    }, 6_000);
    proc.child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.child.kill('SIGTERM');
  });
}

async function main() {
  const runId = randomUUID().slice(0, 8);
  const matchId = `g1-mp-${runId}`;
  const prefix = `krikbuzz:g1-mp-${runId}`;
  const db = createDatabase(getTestDatabaseUrl());
  await ensureMatchInitialized(db.prisma, matchId, { title: 'G1 Two-Process Audit' });
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });

  const commitTsBySeq = new Map<number, number>();
  const commitTimes: number[] = [];
  const allCommittedSeqs: Array<{ seq: number; label: string; pid: number; ts: number }> = [];
  const onBall = (seq: number, ts: number, label: string, pid: number) => {
    if (!commitTsBySeq.has(seq)) {
      commitTsBySeq.set(seq, ts);
      commitTimes.push(ts);
    }
    allCommittedSeqs.push({ seq, label, pid, ts });
  };

  const procA = await spawnBackend('A', matchId, prefix, onBall);
  const procB = await spawnBackend('B', matchId, prefix, onBall);
  const urlA = `http://127.0.0.1:${procA.port}`;
  const urlB = `http://127.0.0.1:${procB.port}`;

  // --- TEST 1: OFFICIAL 50-CLIENT (25 on A + 25 on B) × 60 DELIVERIES BENCHMARK ---
  const TARGET = 60;
  const PER_PROC = 25;
  const latA: number[] = [];
  const latB: number[] = [];
  let totalBallMsgs = 0;
  let dupes = 0;
  let ooo = 0;
  const chatIdsB = new Set<string>();
  const commSeqsB = new Set<number>();
  const clients: WebSocket[] = [];
  const seen = Array.from({ length: PER_PROC * 2 }, () => new Set<number>());
  const lastSeq = new Array<number>(PER_PROC * 2).fill(0);

  const openClient = (idx: number, port: number, lat: number[], isB: boolean) =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=0`);
      clients.push(ws);
      ws.on('message', (raw) => {
        const recvAt = Date.now();
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'ball') {
          const seq = msg.seq as number;
          if (seq > TARGET) return;
          if (seen[idx]!.has(seq)) {
            dupes += 1;
            return;
          }
          if (seq !== lastSeq[idx]! + 1) ooo += 1;
          seen[idx]!.add(seq);
          lastSeq[idx] = seq;
          totalBallMsgs += 1;
          const cTs = commitTsBySeq.get(seq);
          if (cTs !== undefined) lat.push(Math.max(0, recvAt - cTs));
        } else if (isB && msg.type === 'chat') {
          const cm = msg.message as { id?: string } | undefined;
          if (cm?.id) chatIdsB.add(cm.id);
        } else if (isB && msg.type === 'commentary') {
          if (typeof msg.ballSeq === 'number') commSeqsB.add(msg.ballSeq);
        }
      });
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

  await Promise.all([
    ...Array.from({ length: PER_PROC }, (_, i) => openClient(i, procA.port, latA, false)),
    ...Array.from({ length: PER_PROC }, (_, i) => openClient(PER_PROC + i, procB.port, latB, true)),
  ]);

  // Sign up 2 fans across A & B for predictions, chat, and Ask.
  const fans: Array<{ id: string; token: string }> = [];
  for (let i = 0; i < 2; i += 1) {
    const r = await fetch(`${i === 0 ? urlA : urlB}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `g1mp-${runId}-${i}@example.com`, password: 'Password123!', name: `MP Fan ${i}` }),
    });
    const b = (await r.json()) as { token: string; user: { id: string } };
    fans.push({ id: b.user.id, token: b.token });
  }

  let pred201 = 0;
  let chat201 = 0;
  let ask200 = 0;
  const predIds: string[] = [];
  const bg = (async () => {
    while (commitTsBySeq.size < 6) await new Promise((r) => setTimeout(r, 200));
    for (let i = 0; i < fans.length; i += 1) {
      const target = i === 0 ? urlA : urlB;
      const elig = (await (
        await fetch(`${target}/api/matches/${matchId}/predictions/me`, {
          headers: { Authorization: `Bearer ${fans[i]!.token}` },
        })
      ).json()) as { eligible: { cycleNumber: number; innings: number; over: number } | null };
      if (!elig.eligible) continue;
      const pr = await fetch(`${target}/api/matches/${matchId}/predictions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fans[i]!.token}` },
        body: JSON.stringify({
          innings: elig.eligible.innings,
          over: elig.eligible.over,
          bucket: i === 0 ? '6-10' : '11+',
          expectedCycleNumber: elig.eligible.cycleNumber,
        }),
      });
      if (pr.status === 201) {
        const pb = (await pr.json()) as { prediction: { id: string } };
        pred201 += 1;
        predIds.push(pb.prediction.id);
      }
    }
    for (let i = 0; i < 2; i += 1) {
      const [cr, ar] = await Promise.all([
        fetch(`${urlA}/api/matches/${matchId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fans[i]!.token}` },
          body: JSON.stringify({ text: `MP cross-proc chat #${i + 1}` }),
        }),
        fetch(`${i === 0 ? urlA : urlB}/api/matches/${matchId}/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: 'What is the current score?' }),
        }),
      ]);
      if (cr.status === 201) chat201 += 1;
      if (ar.status === 200) ask200 += 1;
      await new Promise((r) => setTimeout(r, 3_500));
    }
  })();

  const startBench = Date.now();
  while (Date.now() - startBench < 160_000) {
    if (seen.every((s) => s.size >= TARGET)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  await bg;
  await new Promise((r) => setTimeout(r, 1_000));

  const benchMetricsA = procA.latestMetrics;
  const benchMetricsB = procB.latestMetrics;
  const settledCount = await db.prisma.prediction.count({ where: { id: { in: predIds }, status: 'SETTLED' } });

  // --- TEST 2: ACTUAL REDIS OUTAGE & RECOVERY (while BOTH processes stay alive!) ---
  const outageStartMs = Date.now();
  const seqBeforeOutage = allCommittedSeqs[allCommittedSeqs.length - 1]?.seq ?? 0;
  execFileSync('docker', ['stop', 'krikbuzz-redis'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 2_000));

  const readyDuringA = await fetch(`${urlA}/api/health/ready`);
  const readyDuringB = await fetch(`${urlB}/api/health/ready`);
  const readyBodyA = (await readyDuringA.json()) as { status: string; redis: string };
  const readyBodyB = (await readyDuringB.json()) as { status: string; redis: string };
  const chatFailClosedDuringOutage = (
    await fetch(`${urlB}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fans[0]!.token}` },
      body: JSON.stringify({ text: 'Must fail closed during Redis outage' }),
    })
  ).status;

  // Let simulator commit several deliveries while Redis is completely stopped.
  await new Promise((r) => setTimeout(r, 5_000));
  const seqAtOutageEnd = allCommittedSeqs[allCommittedSeqs.length - 1]?.seq ?? 0;

  // Restart Redis and measure recovery duration until BOTH processes report 200 ready!
  const recoverStartMs = Date.now();
  execFileSync('docker', ['start', 'krikbuzz-redis'], { stdio: 'ignore' });
  let bothReady = false;
  while (Date.now() - recoverStartMs < 20_000) {
    try {
      const [ra, rb] = await Promise.all([
        fetch(`${urlA}/api/health/ready`),
        fetch(`${urlB}/api/health/ready`),
      ]);
      if (ra.status === 200 && rb.status === 200) {
        bothReady = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const redisRecoveryMs = Date.now() - recoverStartMs;
  const redisOutageDurationMs = Date.now() - outageStartMs;

  // Post a chat on A and confirm it arrives on a fresh WS client connected to B (proves resubscription!).
  const probeClientB = new WebSocket(`ws://127.0.0.1:${procB.port}/ws?matchId=${matchId}&since=${seqAtOutageEnd}`);
  const postRecoveryChatHits: string[] = [];
  const postRecoveryBallSeqs: number[] = [];
  probeClientB.on('message', (raw) => {
    const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    if (m.type === 'chat') {
      const cm = m.message as { text?: string };
      if (cm?.text === 'Post-recovery Redis ping') postRecoveryChatHits.push(cm.text);
    } else if (m.type === 'ball' && typeof m.seq === 'number') {
      postRecoveryBallSeqs.push(m.seq);
    }
  });
  await new Promise<void>((r) => probeClientB.once('open', () => r()));
  await new Promise((r) => setTimeout(r, 1_000));
  await fetch(`${urlA}/api/matches/${matchId}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fans[1]!.token}` },
    body: JSON.stringify({ text: 'Post-recovery Redis ping' }),
  });
  await new Promise((r) => setTimeout(r, 3_000));
  probeClientB.close();

  // --- TEST 3: ACTUAL PROCESS FAILOVER (terminate active simulator leader!) ---
  const activeLeader =
    procA.committedSeqs.length >= procB.committedSeqs.length ? procA : procB;
  const survivor = activeLeader === procA ? procB : procA;
  const seqBeforeKill = allCommittedSeqs[allCommittedSeqs.length - 1]?.seq ?? 0;
  const killStartMs = Date.now();
  await stopProc(activeLeader);

  let takeoverSeq = 0;
  while (Date.now() - killStartMs < 15_000) {
    const hit = allCommittedSeqs.find((e) => e.pid === survivor.pid && e.seq > seqBeforeKill);
    if (hit) {
      takeoverSeq = hit.seq;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const failoverDurationMs = Date.now() - killStartMs;

  // Reconnect a client to survivor from seqBeforeKill and verify zero gaps / zero dupes.
  const survivorCatchup: number[] = [];
  const survWs = new WebSocket(`ws://127.0.0.1:${survivor.port}/ws?matchId=${matchId}&since=${seqBeforeKill}`);
  survWs.on('message', (raw) => {
    const m = JSON.parse(raw.toString('utf8')) as { type: string; seq?: number };
    if (m.type === 'ball' && typeof m.seq === 'number') survivorCatchup.push(m.seq);
  });
  await new Promise((r) => setTimeout(r, 3_000));
  survWs.close();

  for (const ws of clients) ws.close();
  await stopProc(survivor);

  // Verify global sequence integrity across BOTH independent processes!
  const seqList = allCommittedSeqs.map((e) => e.seq).sort((a, b) => a - b);
  const seqUnique = new Set(seqList).size;
  let globalGaps = 0;
  for (let i = 1; i < seqList.length; i += 1) {
    if (seqList[i] !== seqList[i - 1]! + 1) globalGaps += 1;
  }

  const allLat = [...latA, ...latB].sort((a, b) => a - b);
  const sA = [...latA].sort((a, b) => a - b);
  const sB = [...latB].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < Math.min(TARGET, commitTimes.length); i += 1) {
    gaps.push(commitTimes[i]! - commitTimes[i - 1]!);
  }

  console.log(
    JSON.stringify(
      {
        matchId,
        processA: { pid: procA.pid, port: procA.port, committedBalls: procA.committedSeqs.length, metrics: benchMetricsA },
        processB: { pid: procB.pid, port: procB.port, committedBalls: procB.committedSeqs.length, metrics: benchMetricsB },
        benchmark50Clients: {
          expectedMsgs: PER_PROC * 2 * TARGET,
          receivedMsgs: totalBallMsgs,
          missingMsgs: PER_PROC * 2 * TARGET - totalBallMsgs,
          duplicates: dupes,
          outOfOrder: ooo,
          instanceALatencyMs: { mean: Number((latA.reduce((a, b) => a + b, 0) / Math.max(1, latA.length)).toFixed(2)), p95: percentile(sA, 95), max: sA[sA.length - 1] ?? 0 },
          instanceBLatencyMs: { mean: Number((latB.reduce((a, b) => a + b, 0) / Math.max(1, latB.length)).toFixed(2)), p95: percentile(sB, 95), max: sB[sB.length - 1] ?? 0 },
          overallLatencyMs: {
            min: allLat[0] ?? 0,
            mean: Number((allLat.reduce((a, b) => a + b, 0) / Math.max(1, allLat.length)).toFixed(2)),
            p50: percentile(allLat, 50),
            p95: percentile(allLat, 95),
            p99: percentile(allLat, 99),
            max: allLat[allLat.length - 1] ?? 0,
            over1000ms: allLat.filter((x) => x > 1_000).length,
          },
          simulatorCadenceMs: {
            samples: gaps.length,
            min: Math.min(...gaps),
            avg: Number((gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length)).toFixed(1)),
            max: Math.max(...gaps),
            over3000ms: gaps.filter((g) => g > 3_000).length,
          },
          crossInstance: {
            chatSentOnA: chat201,
            chatReceivedOnB: chatIdsB.size,
            commentaryReceivedOnB: commSeqsB.size,
            askOk: ask200,
            predictionsCreated: pred201,
            predictionsSettled: settledCount,
          },
        },
        redisOutageRecovery: {
          outageDurationMs: redisOutageDurationMs,
          ballsCommittedDuringOutage: seqAtOutageEnd - seqBeforeOutage,
          readyStatusDuringA: readyDuringA.status,
          readyBodyA,
          readyStatusDuringB: readyDuringB.status,
          readyBodyB,
          chatFailClosedStatus: chatFailClosedDuringOutage,
          bothReadyAfterRestart: bothReady,
          recoveryDurationMs: redisRecoveryMs,
          postRecoveryChatDeliveredCount: postRecoveryChatHits.length,
          postRecoveryDuplicateCount: postRecoveryBallSeqs.length - new Set(postRecoveryBallSeqs).size,
        },
        processFailover: {
          terminatedLeaderLabel: activeLeader.label,
          terminatedLeaderPid: activeLeader.pid,
          survivorLabel: survivor.label,
          survivorPid: survivor.pid,
          seqBeforeKill,
          takeoverSeq,
          failoverDurationMs,
          survivorCatchupSeqs: survivorCatchup,
          globalTotalCommitted: seqList.length,
          globalUniqueSeqs: seqUnique,
          globalDuplicateSeqs: seqList.length - seqUnique,
          globalSequenceGaps: globalGaps,
        },
      },
      null,
      2,
    ),
  );

  // Cleanup
  await db.prisma.chatMessage.deleteMany({ where: { matchId } });
  await db.prisma.prediction.deleteMany({ where: { matchId } });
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
  await db.prisma.user.deleteMany({ where: { id: { in: fans.map((f) => f.id) } } });
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });
  await db.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
