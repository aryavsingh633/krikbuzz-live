/**
 * Reusable Phase 8 combined performance benchmark (mocked HTTP transport, real AI guards).
 *
 * Tests 50 concurrent WS clients, 60 deliveries at 2s cadence, background commentary worker,
 * Ask the Match, chat moderation, and prediction settlement through the REAL `AiBudgetManager`
 * and concurrency guards with a 1,200ms delayed mocked HTTP transport.
 *
 * Run against dedicated local test DB (`krikbuzz_test`):
 *   npm --workspace=backend exec tsx scripts/bench-phase8.ts
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createDatabase } from '../src/db/prisma.js';
import { createAiClient, DurableAiBudgetManager } from '../src/modules/ai/index.js';
import { createAskIntentClassifier } from '../src/modules/ask/index.js';
import { createChatModerator } from '../src/modules/chat/index.js';
import {
  AiCommentaryWorker,
  createCommentaryService,
  type CommentaryJobPayload,
} from '../src/modules/commentary/index.js';
import {
  ensureMatchInitialized,
  SimulatorScheduler,
  SimulatorService,
} from '../src/modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from '../src/modules/websocket/index.js';
import { getTestDatabaseUrl } from '../src/__tests__/test-db.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

async function main() {
  const TARGET_DELIVERIES = 60;
  const CLIENT_COUNT = 50;
  const SIM_INTERVAL_MS = 2_000;
  const AI_DELAY_MS = 1_200;

  const matchId = `bench-p8-${randomUUID().slice(0, 8)}`;
  const db = createDatabase(getTestDatabaseUrl());
  await ensureMatchInitialized(db.prisma, matchId, { title: 'Phase 8 Combined Benchmark' });

  const simService = new SimulatorService(db.prisma, matchId, {
    enabled: true,
    maxAttempts: 3,
    maxPendingBacklog: 200,
  });
  await simService.recover();

  const wsConfig: WsConfig = {
    heartbeatIntervalMs: 30_000,
    reconcileIntervalMs: 1_000,
    maxConnections: 200,
    maxConcurrentUpgrades: 100,
    maxPayloadBytes: 16_384,
    maxBufferedBytes: 1_048_576,
    replayBatchSize: 500,
    maxReplayBufferEvents: 500,
    maxConcurrentReplays: 20,
    allowedOrigins: [],
    shutdownCloseTimeoutMs: 2_000,
    maxUrlLength: 2_048,
  };

  const wsDataAccess = createPrismaWsDataAccess(db.prisma);
  const wsHub = new WebSocketHub(wsDataAccess, wsConfig);

  let activeAi = 0;
  let peakAi = 0;
  let providerCalls = 0;
  const commentaryLatencies: number[] = [];
  const commentaryCommitTs = new Map<number, number>();

  const delayedMockFetch: typeof fetch = async (_url, init) => {
    activeAi += 1;
    peakAi = Math.max(peakAi, activeAi);
    providerCalls += 1;
    try {
      await new Promise((r) => setTimeout(r, AI_DELAY_MS));
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ content?: string }>;
        response_format?: { json_schema?: { name?: string } };
      };
      const schemaName = body.response_format?.json_schema?.name ?? '';
      const userText = body.messages?.[1]?.content ?? '';

      if (schemaName === 'chat_moderation_decision') {
        return new Response(
          JSON.stringify({
            model: 'mock/p8',
            usage: { total_tokens: 180 },
            choices: [{ message: { content: '{"allowed":true,"category":"SAFE"}' } }],
          }),
          { status: 200 },
        );
      }
      if (schemaName === 'ask_match_intent') {
        return new Response(
          JSON.stringify({
            model: 'mock/p8',
            usage: { total_tokens: 200 },
            choices: [{ message: { content: '{"intent":"CURRENT_SCORE","playerName":null,"inningsNumber":null}' } }],
          }),
          { status: 200 },
        );
      }
      // Commentary batch: generate grounded one-liner matching exact facts.
      const jsonMatch = /<deliveries>([\s\S]*)<\/deliveries>/.exec(userText);
      const list = jsonMatch ? (JSON.parse(jsonMatch[1]!) as Array<Partial<CommentaryJobPayload> & { scoreAfter?: string }>) : [];
      const commentaries = list.map((d) => ({
        seq: d.seq,
        text: d.isWicket
          ? `Wicket! ${d.dismissedPlayer ?? d.batter} is out off ${d.bowler}, score ${d.scoreAfter}.`
          : `${d.batter} takes ${d.battingRuns} off ${d.bowler}, score ${d.scoreAfter}.`,
      }));
      return new Response(
        JSON.stringify({
          model: 'mock/p8',
          usage: { total_tokens: 220 + list.length * 60 },
          choices: [{ message: { content: JSON.stringify({ commentaries }) } }],
        }),
        { status: 200 },
      );
    } finally {
      activeAi -= 1;
    }
  };

  const budget = new DurableAiBudgetManager(
    db.prisma,
    {
      provider: 'groq',
      maxRequestsPerMinute: 25,
      maxRequestsPerDay: 900,
      maxTokensPerMinute: 7_000,
      maxTokensPerDay: 180_000,
      maxConcurrent: 2,
      interactiveReservedRpm: 10,
      interactiveReservedRpd: 300,
      interactiveReservedTpd: 40_000,
    },
    { pruneIntervalMs: 0 },
  );
  // Start benchmark from a clean groq window in krikbuzz_test.
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });

  const sharedClient = createAiClient(
    { provider: 'groq', apiKey: 'mock-key', baseUrl: 'https://api.groq.com/openai/v1' },
    delayedMockFetch,
  );

  const commentaryService = createCommentaryService({
    client: sharedClient,
    model: 'openai/gpt-oss-20b',
    timeoutMs: 10_000,
    budget,
  });
  const commentaryWorker = new AiCommentaryWorker(
    db.prisma,
    commentaryService,
    {
      enabled: true,
      hasCredentialsAndModel: true,
      batchSize: 5,
      batchWaitMs: 2_500,
      maxConcurrent: 1,
      leaseMs: 30_000,
    },
    (ev) => {
      commentaryCommitTs.set(ev.ballSeq, Date.now());
      wsHub.broadcastCommentary(ev);
    },
  );

  const app = createApp({
    prisma: db.prisma,
    env: {
      jwtSecret: 'phase8-benchmark-secret-key-at-least-32-bytes-long',
      jwtExpiresIn: '1h',
      jwtIssuer: 'krikbuzz-live-bench',
      jwtAudience: 'krikbuzz-live-api-bench',
      bcryptRounds: 4,
      trustProxy: false,
      authRateLimitWindowMs: 60_000,
      authRateLimitMaxIp: 500,
      authRateLimitMaxLoginAccount: 500,
      authMaxConcurrentBcrypt: 50,
      aiProvider: 'groq',
      groqApiKey: 'mock-key',
      groqBaseUrl: 'https://api.groq.com/openai/v1',
      groqModerationModel: 'openai/gpt-oss-20b',
      groqCommentaryModel: 'openai/gpt-oss-20b',
      groqAskModel: 'openai/gpt-oss-20b',
    },
    aiBudget: budget,
    chatModerator: createChatModerator({
      client: sharedClient,
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      timeoutMs: 10_000,
      maxConcurrent: 2,
      budget,
    }),
    askIntentClassifier: createAskIntentClassifier({
      client: sharedClient,
      model: 'openai/gpt-oss-20b',
      timeoutMs: 10_000,
      budget,
    }),
    demoSimulatorService: simService,
  });

  const server = createServer(app);
  await wsHub.attachSimulator(matchId, simService);
  wsHub.start();
  const wsServer = attachWebSocketServer(server, wsHub, wsDataAccess, wsConfig);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=0`;

  const commitTsBySeq = new Map<number, number>();
  const commitOrderTimes: number[] = [];
  const unsubSim = simService.onDeliveryCommitted((ev) => {
    const ts = Date.now();
    commitTsBySeq.set(ev.seq, ts);
    commitOrderTimes.push(ts);
  });

  const ballLatencies: number[] = [];
  let totalBallMsgs = 0;
  let duplicates = 0;
  let outOfOrder = 0;
  let totalCommMsgs = 0;
  const seenByClient = Array.from({ length: CLIENT_COUNT }, () => new Set<number>());
  const lastSeqByClient = new Array<number>(CLIENT_COUNT).fill(0);
  const commSeenByClient = Array.from({ length: CLIENT_COUNT }, () => new Set<number>());
  const chatSeenIds = new Set<string>();
  let totalChatMsgs = 0;

  const clients: WebSocket[] = [];
  await Promise.all(
    Array.from({ length: CLIENT_COUNT }, (_, idx) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        clients.push(ws);
        ws.on('message', (raw) => {
          const recvAt = Date.now();
          const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          if (msg.type === 'ball') {
            const seq = msg.seq as number;
            if (seq > TARGET_DELIVERIES) return;
            if (seenByClient[idx]!.has(seq)) {
              duplicates += 1;
              return;
            }
            if (seq !== lastSeqByClient[idx]! + 1) outOfOrder += 1;
            seenByClient[idx]!.add(seq);
            lastSeqByClient[idx] = seq;
            totalBallMsgs += 1;
            const cTs = commitTsBySeq.get(seq);
            if (cTs !== undefined) ballLatencies.push(Math.max(0, recvAt - cTs));
          } else if (msg.type === 'commentary') {
            const seq = msg.ballSeq as number;
            if (commSeenByClient[idx]!.has(seq)) return;
            commSeenByClient[idx]!.add(seq);
            totalCommMsgs += 1;
            const cTs = commentaryCommitTs.get(seq);
            if (cTs !== undefined) commentaryLatencies.push(Math.max(0, recvAt - cTs));
          } else if (msg.type === 'chat') {
            const chatMsg = msg.message as { id?: string } | undefined;
            if (typeof chatMsg?.id === 'string') {
              chatSeenIds.add(chatMsg.id);
              totalChatMsgs += 1;
            }
          }
        });
        ws.once('open', () => resolve());
        ws.once('error', reject);
      }),
    ),
  );

  const rssStartMb = process.memoryUsage().rss / (1024 * 1024);
  const scheduler = new SimulatorScheduler(db.prisma, simService, {
    matchId,
    intervalMs: SIM_INTERVAL_MS,
    leaseDurationMs: 10_000,
    leaseRenewIntervalMs: 3_000,
  });
  scheduler.start();
  commentaryWorker.start();

  // Sign up 3 fans for concurrent chat moderation + predictions alongside Ask + commentary.
  const fans: Array<{ id: string; token: string }> = [];
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `bench8-${matchId}-${i}@example.com`,
        password: 'Password123!',
        name: `Bench8 Fan ${i + 1}`,
      }),
    });
    const body = (await res.json()) as { token: string; user: { id: string } };
    fans.push({ id: body.user.id, token: body.token });
  }

  // Fire interactive Ask, chat moderation, and predictions while background commentary worker is active.
  let askOk = 0;
  let askErrors = 0;
  let chatOk = 0;
  let chatErrors = 0;
  let predOk = 0;
  let predErrors = 0;
  const submittedPredictionIds: string[] = [];
  const submittedPredictionTargets: Array<{ fanIdx: number; innings: number; over: number; cycleNumber: number; bucket: string }> = [];
  const approvedChatIds: string[] = [];
  const rejectedChatResponses: Array<{ status: number; code: string | null }> = [];
  const buckets = ['0-5', '6-10', '11+'] as const;

  const askTask = (async () => {
    while (commitTsBySeq.size < 6) {
      await new Promise((r) => setTimeout(r, 200));
    }
    for (let i = 0; i < fans.length; i += 1) {
      const fan = fans[i]!;
      // Fetch actual eligible upcoming innings/over from the authoritative predictions endpoint.
      const eligRes = await fetch(`${baseUrl}/api/matches/${matchId}/predictions/me`, {
        headers: { Authorization: `Bearer ${fan.token}` },
      });
      if (eligRes.status !== 200) {
        predErrors += 1;
        continue;
      }
      const eligBody = (await eligRes.json()) as {
        eligible: { cycleNumber: number; innings: number; over: number; status: 'OPEN' } | null;
      };
      if (!eligBody.eligible) {
        predErrors += 1;
        continue;
      }
      const bucket = buckets[i % buckets.length]!;
      const pr = await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({
          innings: eligBody.eligible.innings,
          over: eligBody.eligible.over,
          bucket,
          expectedCycleNumber: eligBody.eligible.cycleNumber,
        }),
      });
      if (pr.status === 201) {
        const predBody = (await pr.json()) as { prediction?: { id?: string } };
        const predId = predBody.prediction?.id;
        if (typeof predId !== 'string') {
          throw new Error('Prediction 201 response missing prediction.id');
        }
        predOk += 1;
        submittedPredictionIds.push(predId);
        submittedPredictionTargets.push({
          fanIdx: i,
          innings: eligBody.eligible.innings,
          over: eligBody.eligible.over,
          cycleNumber: eligBody.eligible.cycleNumber,
          bucket,
        });
      } else {
        predErrors += 1;
      }
    }
    for (let i = 0; i < 3; i += 1) {
      const [askRes, chatRes] = await Promise.all([
        fetch(`${baseUrl}/api/matches/${matchId}/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: 'What is the current score?' }),
        }),
        fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fans[i]!.token}` },
          body: JSON.stringify({ text: `Great match cheer #${i + 1}!` }),
        }),
      ]);
      if (askRes.status === 200) askOk += 1;
      else askErrors += 1;
      if (chatRes.status === 201) {
        const chatBody = (await chatRes.json()) as { message?: { id?: string } };
        const chatId = chatBody.message?.id;
        if (typeof chatId !== 'string') {
          throw new Error('Chat 201 response missing message.id');
        }
        chatOk += 1;
        approvedChatIds.push(chatId);
      } else {
        const errBody = (await chatRes.json().catch(() => ({}))) as { code?: string };
        chatErrors += 1;
        rejectedChatResponses.push({ status: chatRes.status, code: errBody.code ?? null });
      }
      await new Promise((r) => setTimeout(r, 3_500));
    }
  })();

  const startWait = Date.now();
  while (Date.now() - startWait < 160_000) {
    if (seenByClient.every((s) => s.size >= TARGET_DELIVERIES)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  await askTask;
  await new Promise((r) => setTimeout(r, 1_500));

  const queueStats = await commentaryWorker.getStats();
  const budgetSnap = await budget.snapshotAsync();
  const rssEndMb = process.memoryUsage().rss / (1024 * 1024);

  const persistedPredictions =
    submittedPredictionIds.length > 0
      ? await db.prisma.prediction.findMany({
          where: { id: { in: submittedPredictionIds } },
          select: {
            id: true,
            status: true,
            matchCycleId: true,
            inningsNumber: true,
            overNumber: true,
            bucket: true,
            pointsAwarded: true,
            settledAt: true,
          },
        })
      : [];
  const overResultsForPredictions =
    persistedPredictions.length > 0
      ? await db.prisma.overResult.findMany({
          where: {
            OR: persistedPredictions.map((p) => ({
              matchCycleId: p.matchCycleId,
              inningsNumber: p.inningsNumber,
              overNumber: p.overNumber,
            })),
          },
          select: {
            matchCycleId: true,
            inningsNumber: true,
            overNumber: true,
            status: true,
            totalRuns: true,
            actualBucket: true,
          },
        })
      : [];
  const overResultByKey = new Map(
    overResultsForPredictions.map((r) => [`${r.matchCycleId}:${r.inningsNumber}:${r.overNumber}`, r]),
  );
  const settledPredictions = persistedPredictions.filter((p) => p.status === 'SETTLED');
  const pendingPredictions = persistedPredictions.filter((p) => p.status === 'PENDING');
  const voidedPredictions = persistedPredictions.filter((p) => p.status === 'VOIDED');
  const allSettledHaveFields = settledPredictions.every((p) => {
    const overRes = overResultByKey.get(`${p.matchCycleId}:${p.inningsNumber}:${p.overNumber}`);
    return (
      p.pointsAwarded !== null &&
      p.settledAt !== null &&
      overRes !== undefined &&
      overRes.status === 'COMPLETED' &&
      overRes.actualBucket !== null
    );
  });
  const pointsAwardedTotal = settledPredictions.reduce(
    (sum, p) => sum + (p.pointsAwarded ?? 0),
    0,
  );

  const persistedChatRows = await db.prisma.chatMessage.findMany({
    where: { matchId },
    select: { id: true, moderationStatus: true },
  });
  const approvedIdSet = new Set(approvedChatIds);
  const allChatApproved = persistedChatRows.every((r) => r.moderationStatus === 'APPROVED');
  const dbChatMatchesHttp201 =
    persistedChatRows.length === approvedIdSet.size &&
    persistedChatRows.every((r) => approvedIdSet.has(r.id));
  const wsChatMatchesHttp201 =
    chatSeenIds.size === approvedIdSet.size &&
    [...chatSeenIds].every((id) => approvedIdSet.has(id));
  const unmoderatedPersisted = persistedChatRows.filter((r) => r.moderationStatus !== 'APPROVED').length;

  await scheduler.stop();
  await commentaryWorker.stop();
  unsubSim();
  for (const ws of clients) ws.close();
  await wsServer.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));

  const sortedBall = [...ballLatencies].sort((a, b) => a - b);
  const sortedComm = [...commentaryLatencies].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < Math.min(TARGET_DELIVERIES, commitOrderTimes.length); i += 1) {
    gaps.push(commitOrderTimes[i]! - commitOrderTimes[i - 1]!);
  }

  console.log(
    JSON.stringify(
      {
        matchId,
        clients: CLIENT_COUNT,
        targetDeliveries: TARGET_DELIVERIES,
        ballMessagesDelivered: totalBallMsgs,
        missingBallMessages: CLIENT_COUNT * TARGET_DELIVERIES - totalBallMsgs,
        duplicates,
        outOfOrder,
        ballLatencyMs: {
          min: sortedBall[0] ?? null,
          mean: Number((ballLatencies.reduce((a, b) => a + b, 0) / Math.max(1, ballLatencies.length)).toFixed(2)),
          p50: percentile(sortedBall, 50),
          p95: percentile(sortedBall, 95),
          p99: percentile(sortedBall, 99),
          max: sortedBall[sortedBall.length - 1] ?? null,
          over1000ms: sortedBall.filter((x) => x > 1_000).length,
        },
        simulatorCadenceMs: {
          samples: gaps.length,
          min: Math.min(...gaps),
          avg: Number((gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length)).toFixed(1)),
          max: Math.max(...gaps),
          over3000ms: gaps.filter((g) => g > 3_000).length,
        },
        commentary: {
          queueStats,
          commentaryFanoutMsgs: totalCommMsgs,
          commentaryLatencyMs: {
            min: sortedComm[0] ?? null,
            p50: percentile(sortedComm, 50),
            p95: percentile(sortedComm, 95),
            max: sortedComm[sortedComm.length - 1] ?? null,
          },
        },
        aiBudget: {
          providerCalls,
          observedPeakConcurrency: peakAi,
          maxConcurrent: budgetSnap.maxConcurrent,
          requestsLastDay: budgetSnap.requestsLastDay,
          tokensLastMinute: budgetSnap.tokensLastMinute,
        },
        interactiveAsk: { ok200: askOk, errors: askErrors },
        interactiveChat: {
          ok201: chatOk,
          errors: chatErrors,
          rejectedResponses: rejectedChatResponses,
          dbPersistedCount: persistedChatRows.length,
          allChatApproved,
          unmoderatedPersisted,
          dbChatMatchesHttp201,
          wsUniqueChatIds: chatSeenIds.size,
          wsTotalChatMsgs: totalChatMsgs,
          wsChatMatchesHttp201,
        },
        predictions: {
          created201: predOk,
          errors: predErrors,
          targets: submittedPredictionTargets,
          persisted: persistedPredictions.length,
          settled: settledPredictions.length,
          pending: pendingPredictions.length,
          voided: voidedPredictions.length,
          allSettledHaveFields,
          pointsAwardedTotal,
          details: persistedPredictions.map((p) => {
            const overRes = overResultByKey.get(
              `${p.matchCycleId}:${p.inningsNumber}:${p.overNumber}`,
            );
            return {
              innings: p.inningsNumber,
              over: p.overNumber,
              predictedBucket: p.bucket,
              status: p.status,
              pointsAwarded: p.pointsAwarded,
              actualRuns: overRes?.totalRuns ?? null,
              actualBucket: overRes?.actualBucket ?? null,
            };
          }),
        },
        memoryRssMb: { start: Number(rssStartMb.toFixed(2)), end: Number(rssEndMb.toFixed(2)) },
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
  await db.prisma.overResult.deleteMany({ where: { matchCycle: { matchId } } });
  await db.prisma.ballDelivery.deleteMany({ where: { matchId } });
  await db.prisma.innings.deleteMany({ where: { matchCycle: { matchId } } });
  await db.prisma.simulatorLease.deleteMany({ where: { matchId } });
  await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
  await db.prisma.matchCycle.deleteMany({ where: { matchId } });
  await db.prisma.match.deleteMany({ where: { id: matchId } });
  await db.prisma.user.deleteMany({ where: { id: { in: fans.map((f) => f.id) } } });
  await db.prisma.aiUsageEvent.deleteMany({ where: { provider: 'groq' } });
  budget.close();
  await db.disconnect();

  if (unmoderatedPersisted > 0 || !dbChatMatchesHttp201 || !wsChatMatchesHttp201) {
    throw new Error('Chat moderation persistence/broadcast invariant violated');
  }
  if (predOk !== fans.length || settledPredictions.length === 0 || !allSettledHaveFields) {
    throw new Error(
      `Prediction submit/settle invariant failed (created=${predOk}/${fans.length}, settled=${settledPredictions.length}, allSettledHaveFields=${allSettledHaveFields})`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
