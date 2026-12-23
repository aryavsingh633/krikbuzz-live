import { createServer } from 'node:http';
import { createApp } from './app.js';
import { parseEnv } from './config/env.js';
import { createDatabase } from './db/prisma.js';
import { createAuthRateLimiter } from './middleware/auth-rate-limit.js';
import {
  AiBudgetManager,
  createAiClient,
  createAiModerationConfig,
} from './modules/ai/index.js';
import { createChatRateLimiter } from './modules/chat/index.js';
import {
  AiCommentaryWorker,
  createCommentaryService,
} from './modules/commentary/index.js';
import {
  DEMO_MATCH_ID,
  ensureMatchInitialized,
  SimulatorScheduler,
  SimulatorService,
} from './modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from './modules/websocket/index.js';

async function main() {
  const env = parseEnv(process.env);
  const db = createDatabase(env.databaseUrl);
  await db.checkConnectivity();

  // Idempotently seed teams/players and permanent "demo" match before serving traffic.
  const initResult = await ensureMatchInitialized(db.prisma, DEMO_MATCH_ID);
  console.log(
    `[server] Demo match ready (id=${initResult.matchId}, createdInitialCycle=${initResult.createdInitialCycle})`,
  );

  const demoSimulatorService = new SimulatorService(db.prisma, DEMO_MATCH_ID, {
    enabled: env.aiCommentaryEnabled,
    maxAttempts: env.aiCommentaryMaxAttempts,
    maxPendingBacklog: env.aiCommentaryMaxPendingBacklog,
  });
  await demoSimulatorService.recover();

  const scheduler = env.simulatorEnabled
    ? new SimulatorScheduler(db.prisma, demoSimulatorService, {
        matchId: DEMO_MATCH_ID,
        intervalMs: env.simulatorIntervalMs,
        leaseDurationMs: env.simulatorLeaseDurationMs,
        leaseRenewIntervalMs: env.simulatorLeaseRenewIntervalMs,
      })
    : null;

  const rateLimiter = createAuthRateLimiter({
    windowMs: env.authRateLimitWindowMs,
    maxIpRequests: env.authRateLimitMaxIp,
    maxLoginAccountRequests: env.authRateLimitMaxLoginAccount,
    maxConcurrentAuthOps: env.authMaxConcurrentBcrypt,
  });
  const chatPostRateLimiter = createChatRateLimiter();
  const chatReadRateLimiter = createChatRateLimiter({
    maxRequests: 120,
    windowMs: 60_000,
    keyStrategy: 'ip',
    code: 'CHAT_READ_RATE_LIMITED',
    message: 'Too many chat history requests. Please slow down.',
  });
  const askRateLimiter = createChatRateLimiter({
    maxRequests: env.aiAskRateLimitPerIpPerMinute,
    windowMs: 60_000,
    keyStrategy: 'ip',
    code: 'ASK_RATE_LIMITED',
    message: 'Too many Ask the Match questions. Please wait a minute and try again.',
  });

  // Attach native WebSocket server to the same HTTP server (single public origin/port).
  const wsConfig: WsConfig = {
    heartbeatIntervalMs: env.wsHeartbeatIntervalMs,
    reconcileIntervalMs: env.wsReconcileIntervalMs,
    maxConnections: env.wsMaxConnections,
    maxConcurrentUpgrades: env.wsMaxConcurrentUpgrades,
    maxPayloadBytes: env.wsMaxPayloadBytes,
    maxBufferedBytes: env.wsMaxBufferedBytes,
    replayBatchSize: env.wsReplayBatchSize,
    maxReplayBufferEvents: env.wsMaxReplayBufferEvents,
    maxConcurrentReplays: env.wsMaxConcurrentReplays,
    allowedOrigins: env.wsAllowedOrigins,
    shutdownCloseTimeoutMs: 2_000,
    maxUrlLength: 2_048,
  };
  const wsDataAccess = createPrismaWsDataAccess(db.prisma);
  const wsHub = new WebSocketHub(wsDataAccess, wsConfig);

  const aiConfig = createAiModerationConfig(env);
  const aiBudget = new AiBudgetManager({
    provider: aiConfig.provider,
    maxRequestsPerMinute: env.aiGlobalMaxRequestsPerMinute,
    maxRequestsPerDay: env.aiGlobalMaxRequestsPerDay,
    maxTokensPerMinute: env.aiGlobalMaxTokensPerMinute,
    maxTokensPerDay: env.aiGlobalMaxTokensPerDay,
    maxConcurrent: env.aiGlobalMaxConcurrent,
    interactiveReservedRpm: env.aiInteractiveReservedRpm,
    interactiveReservedRpd: env.aiInteractiveReservedRpd,
    interactiveReservedTpd: env.aiInteractiveReservedTpd,
  });
  // Approximate lower-bound daily awareness from completed commentary batches (NOT exact usage).
  // Moderation, Ask the Match, and failed provider calls are not persisted in the current schema.
  const recentCommentaryRows = await db.prisma.aiCommentary.findMany({
    where: { createdAt: { gte: new Date(Date.now() - 86_400_000) } },
    select: { createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: env.aiGlobalMaxRequestsPerDay * env.aiCommentaryBatchSize,
  });
  const sampledBatchTimestamps = recentCommentaryRows
    .filter((_, idx) => idx % env.aiCommentaryBatchSize === 0)
    .map((r) => r.createdAt);
  aiBudget.seedRecentDailyUsage(sampledBatchTimestamps);
  if (sampledBatchTimestamps.length > 0) {
    console.log(
      `[ai-budget] Startup estimate seeded with ${sampledBatchTimestamps.length} commentary batch call(s) (moderation/Ask/failed calls are not durable without an ai_usage_events table).`,
    );
  }

  const commentaryModel =
    env.aiProvider === 'groq' ? env.groqCommentaryModel : env.openRouterCommentaryModel;
  const askModel = env.aiProvider === 'groq' ? env.groqAskModel : env.openRouterAskModel;
  const backgroundRpm = Math.max(0, env.aiGlobalMaxRequestsPerMinute - env.aiInteractiveReservedRpm);
  const backgroundRpd = Math.max(0, env.aiGlobalMaxRequestsPerDay - env.aiInteractiveReservedRpd);
  console.log(
    `[ai] provider=${aiConfig.provider} credentials=${aiConfig.apiKey ? 'configured' : 'MISSING'} modModel=${aiConfig.moderationModel || 'MISSING'} commModel=${commentaryModel || 'MISSING'} askModel=${askModel || 'MISSING'} commEnabled=${env.aiCommentaryEnabled} commBatchSize=${env.aiCommentaryBatchSize} commBatchWaitMs=${env.aiCommentaryBatchWaitMs} commMaxConcurrent=${env.aiCommentaryMaxConcurrent} commTimeoutMs=${env.aiCommentaryTimeoutMs} commMaxAttempts=${env.aiCommentaryMaxAttempts} globalRpm=${env.aiGlobalMaxRequestsPerMinute} bgRpmCap=${backgroundRpm} bgRpdCap=${backgroundRpd}`,
  );

  const commentaryService = createCommentaryService({
    client: createAiClient(aiConfig),
    model: commentaryModel,
    timeoutMs: env.aiCommentaryTimeoutMs,
    budget: aiBudget,
  });
  const commentaryWorker = new AiCommentaryWorker(
    db.prisma,
    commentaryService,
    {
      enabled: env.aiCommentaryEnabled,
      hasCredentialsAndModel: Boolean(aiConfig.apiKey && commentaryModel),
      batchSize: env.aiCommentaryBatchSize,
      batchWaitMs: env.aiCommentaryBatchWaitMs,
      maxConcurrent: env.aiCommentaryMaxConcurrent,
      leaseMs: env.aiCommentaryLeaseMs,
    },
    (event) => {
      wsHub.broadcastCommentary(event);
    },
  );

  const app = createApp({
    prisma: db.prisma,
    env,
    rateLimiter,
    chatPostRateLimiter,
    chatReadRateLimiter,
    askRateLimiter,
    aiBudget,
    getCommentaryStatus: () => commentaryWorker.getStatus(),
    onChatMessageCommitted: (event) => {
      wsHub.broadcastChatMessage(event);
    },
    demoSimulatorService,
  });
  const server = createServer(app);

  await wsHub.attachSimulator(DEMO_MATCH_ID, demoSimulatorService);
  wsHub.start();
  const wsServer = attachWebSocketServer(server, wsHub, wsDataAccess, wsConfig);

  let isShuttingDown = false;

  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[server] Received ${signal}. Shutting down gracefully...`);

    const forceExitTimer = setTimeout(() => {
      console.error('[server] Forced shutdown after timeout.');
      process.exit(1);
    }, 10_000);
    forceExitTimer.unref();

    // Ordered shutdown: stop new simulator ticks -> stop commentary worker ->
    // stop WS upgrades/timers/sockets -> close rate limiters & HTTP server -> disconnect DB.
    if (scheduler) {
      await scheduler.stop();
    }
    await commentaryWorker.stop();
    await wsServer.close();
    rateLimiter.close();
    chatPostRateLimiter.close();
    chatReadRateLimiter.close();
    askRateLimiter.close();

    server.close(async (closeErr) => {
      if (closeErr) {
        console.error('[server] Error closing HTTP server:', closeErr.message);
      }
      try {
        await db.disconnect();
        console.log('[server] Shutdown complete.');
        process.exit(closeErr ? 1 : 0);
      } catch (dbErr) {
        console.error(
          '[server] Error disconnecting database:',
          dbErr instanceof Error ? dbErr.message : dbErr,
        );
        process.exit(1);
      }
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  server.listen(env.port, '0.0.0.0', () => {
    console.log(
      `[server] Krikbuzz Live backend listening on http://127.0.0.1:${env.port} (${env.nodeEnv})`,
    );
    if (scheduler) {
      scheduler.start();
    } else {
      console.log('[server] Background simulator disabled via SIMULATOR_ENABLED=false');
    }
    commentaryWorker.start();
    console.log(`[commentary-worker] status=${commentaryWorker.getWorkerState()}`);
  });
}

main().catch((err) => {
  console.error('[server] Failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
