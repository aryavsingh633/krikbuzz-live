/**
 * Standalone G1 backend OS process spawned by `audit-g1-multiprocess.ts`.
 * Each invocation has its own OS PID, HTTP/WS port, PostgreSQL pool, Redis pub/sub clients,
 * WebSocketHub, SimulatorScheduler, and mocked AiCommentaryWorker.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  AiInningsSummaryWorker,
  createInningsSummaryService,
} from '../src/modules/innings-summary/index.js';
import { createRedisManager, RedisEventTransport } from '../src/modules/redis/index.js';
import { SimulatorScheduler, SimulatorService } from '../src/modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from '../src/modules/websocket/index.js';
import { getTestDatabaseUrl } from '../src/__tests__/test-db.js';

const matchId = process.env.G1_MATCH_ID!;
const redisPrefix = process.env.G1_REDIS_PREFIX!;
const redisUrl = process.env.G1_REDIS_URL ?? 'redis://127.0.0.1:6379';
const label = process.env.G1_LABEL ?? 'A';
const enableCommentary = process.env.G1_COMMENTARY === 'true';
const enableSummary = process.env.G2_SUMMARY === 'true';
const summaryDelayMs = Number(process.env.G2_SUMMARY_DELAY_MS ?? '1500');
const simIntervalMs = Number(process.env.G1_SIM_INTERVAL_MS ?? '2000');
const leaseDurationMs = Number(process.env.G1_LEASE_MS ?? '4000');
const leaseRenewMs = Number(process.env.G1_LEASE_RENEW_MS ?? '1200');

function emit(obj: Record<string, unknown>) {
  process.stdout.write(`__G1__${JSON.stringify(obj)}\n`);
}

async function main() {
  const db = createDatabase(getTestDatabaseUrl());
  const redis = createRedisManager({
    enabled: true,
    url: redisUrl,
    keyPrefix: redisPrefix,
    connectTimeoutMs: 3_000,
    reconnectMaxDelayMs: 500,
    rateLimitFailOpen: false,
  });
  await redis.connect();
  const transport = new RedisEventTransport(redis);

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

  const da = createPrismaWsDataAccess(db.prisma);
  const hub = new WebSocketHub(da, wsConfig, transport);
  const sim = new SimulatorService(
    db.prisma,
    matchId,
    { enabled: enableCommentary, maxAttempts: 3, maxPendingBacklog: 200 },
    { enabled: enableSummary, maxAttempts: 3 },
  );
  await sim.recover();

  const aiCounts = { commentary: 0, summary: 0, moderation: 0, ask: 0 };
  const mockFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ content?: string }>;
      response_format?: { json_schema?: { name?: string } };
    };
    const schemaName = body.response_format?.json_schema?.name ?? '';
    const userText = body.messages?.[1]?.content ?? '';
    if (schemaName === 'innings_summary_highlights') {
      aiCounts.summary += 1;
      await new Promise((r) => setTimeout(r, summaryDelayMs));
      const rawJson = userText.replace(/^<facts>/, '').replace(/<\/facts>$/, '');
      const parsed = JSON.parse(rawJson) as {
        allowlistedFacts: Array<{ factId: string; category: string; factLine: string }>;
      };
      const picked: Array<{ factId: string; category: string; factLine: string }> = [];
      const seenCats = new Set<string>();
      for (const f of parsed.allowlistedFacts) {
        if (seenCats.has(f.category)) continue;
        picked.push(f);
        seenCats.add(f.category);
        if (picked.length === 3) break;
      }
      const highlights = picked.map((f) => ({
        factId: f.factId,
        title: `Highlight ${f.factId.replace(/_/g, ' ').toLowerCase()}`,
        description: f.factLine,
      }));
      return new Response(
        JSON.stringify({
          model: 'mock/g2-summary',
          usage: { total_tokens: 680 },
          choices: [{ message: { content: JSON.stringify({ highlights }) } }],
        }),
        { status: 200 },
      );
    }
    await new Promise((r) => setTimeout(r, 600));
    if (schemaName === 'chat_moderation_decision') {
      aiCounts.moderation += 1;
      return new Response(
        JSON.stringify({
          model: 'mock/g1-proc',
          usage: { total_tokens: 150 },
          choices: [{ message: { content: '{"allowed":true,"category":"SAFE"}' } }],
        }),
        { status: 200 },
      );
    }
    if (schemaName === 'ask_match_intent') {
      aiCounts.ask += 1;
      return new Response(
        JSON.stringify({
          model: 'mock/g1-proc',
          usage: { total_tokens: 180 },
          choices: [{ message: { content: '{"intent":"CURRENT_SCORE","playerName":null,"inningsNumber":null}' } }],
        }),
        { status: 200 },
      );
    }
    aiCounts.commentary += 1;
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
        model: 'mock/g1-proc',
        usage: { total_tokens: 200 + list.length * 50 },
        choices: [{ message: { content: JSON.stringify({ commentaries }) } }],
      }),
      { status: 200 },
    );
  };

  const client = createAiClient(
    { provider: 'groq', apiKey: 'mock-key', baseUrl: 'https://api.groq.com/openai/v1' },
    mockFetch,
  );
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

  const commWorker = new AiCommentaryWorker(
    db.prisma,
    createCommentaryService({ client, model: 'openai/gpt-oss-20b', timeoutMs: 10_000, budget }),
    { enabled: enableCommentary, hasCredentialsAndModel: true, batchSize: 5, batchWaitMs: 2_500, maxConcurrent: 1, leaseMs: 30_000 },
    (ev) => hub.publishCommentary(ev),
  );
  const summaryWorker = new AiInningsSummaryWorker(
    db.prisma,
    createInningsSummaryService({ client, model: 'openai/gpt-oss-20b', timeoutMs: 10_000, budget }),
    { enabled: enableSummary, hasCredentialsAndModel: true, pollIntervalMs: 400, leaseMs: 30_000, matchId },
    (ev) => {
      emit({
        event: 'SUMMARY_COMMITTED',
        label,
        pid: process.pid,
        cycleNumber: ev.cycleNumber,
        inningsNumber: ev.inningsNumber,
        terminalSeq: ev.terminalSeq,
        summaryId: ev.summary.id,
        ts: Date.now(),
      });
      hub.publishInningsSummary(ev);
    },
  );

  const app = createApp({
    prisma: db.prisma,
    env: {
      jwtSecret: 'g1-multiprocess-audit-secret-key-at-least-32-bytes',
      jwtExpiresIn: '1h',
      jwtIssuer: 'krikbuzz-live',
      jwtAudience: 'krikbuzz-live-api',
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
    redis,
    aiBudget: budget,
    chatModerator: createChatModerator({
      client,
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      timeoutMs: 10_000,
      maxConcurrent: 2,
      budget,
    }),
    askIntentClassifier: createAskIntentClassifier({
      client,
      model: 'openai/gpt-oss-20b',
      timeoutMs: 10_000,
      budget,
    }),
    onChatMessageCommitted: (ev) => hub.publishChatMessage(ev),
    demoSimulatorService: sim,
  });

  const server = createServer(app);
  await hub.attachSimulator(matchId, sim);
  await hub.startTransport();
  hub.start();
  const wsServer = attachWebSocketServer(server, hub, da, wsConfig);

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  sim.onDeliveryCommitted((ev) => {
    emit({
      event: 'BALL_COMMITTED',
      label,
      pid: process.pid,
      seq: ev.seq,
      inningsCompleted: ev.inningsCompleted,
      cycleNumber: ev.cycleNumber,
      inningsNumber: ev.inningsNumber,
      ts: Date.now(),
    });
  });

  const scheduler =
    process.env.G1_DISABLE_SCHEDULER === 'true'
      ? null
      : new SimulatorScheduler(db.prisma, sim, {
          matchId,
          intervalMs: simIntervalMs,
          leaseDurationMs,
          leaseRenewIntervalMs: leaseRenewMs,
        });
  if (process.env.G1_SIM_WAIT_START === 'true' && scheduler) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      if (chunk.includes('START')) scheduler.start();
    });
  } else {
    scheduler?.start();
  }
  commWorker.start();
  summaryWorker.start();

  const metricsTimer = setInterval(() => {
    const cpu = process.cpuUsage();
    emit({
      event: 'METRICS',
      label,
      pid: process.pid,
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
      cpuUserMs: Number((cpu.user / 1000).toFixed(1)),
      cpuSysMs: Number((cpu.system / 1000).toFixed(1)),
      aiCounts,
      transport: hub.getTransportMetrics(),
      ws: hub.getMetrics(),
    });
  }, 5_000);
  metricsTimer.unref();

  emit({ event: 'READY', label, pid: process.pid, port });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(metricsTimer);
    const cpu = process.cpuUsage();
    emit({
      event: 'FINAL_METRICS',
      label,
      pid: process.pid,
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
      cpuUserMs: Number((cpu.user / 1000).toFixed(1)),
      cpuSysMs: Number((cpu.system / 1000).toFixed(1)),
      aiCounts,
      transport: hub.getTransportMetrics(),
      ws: hub.getMetrics(),
    });
    if (scheduler) await scheduler.stop();
    await summaryWorker.stop();
    await commWorker.stop();
    await wsServer.close();
    await redis.close();
    await new Promise<void>((r) => server.close(() => r()));
    budget.close();
    await db.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
