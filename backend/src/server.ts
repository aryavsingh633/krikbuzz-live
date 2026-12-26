import { createServer } from 'node:http';
import { createApp } from './app.js';
import { parseEnv } from './config/env.js';
import { createDatabase } from './db/prisma.js';
import { createAuthRateLimiter } from './middleware/auth-rate-limit.js';
import {
  assessCommentaryCapacity,
  createAiClient,
  createAiModerationConfig,
  DurableAiBudgetManager,
  isReasoningModelName,
} from './modules/ai/index.js';
import { createChatRateLimiter } from './modules/chat/index.js';
import {
  AiCommentaryWorker,
  createCommentaryService,
} from './modules/commentary/index.js';
import {
  AiInningsSummaryWorker,
  createInningsSummaryService,
} from './modules/innings-summary/index.js';
import {
  createWebPushSender,
  PushNotificationWorker,
} from './modules/push/index.js';
import {
  createDistributedAuthRateLimiter,
  createRedisManager,
  createRedisRateLimiter,
  InProcessEventTransport,
  RedisEventTransport,
} from './modules/redis/index.js';
import {
  DEMO_MATCH_2_ID,
  DEMO_MATCH_ID,
  ensureMatchInitialized,
  SIMULATED_MATCH_IDS,
  SIMULATED_MATCH_PRESETS,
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
  const db = createDatabase(env.databaseUrl, {
    max: env.pgPoolMax,
    idleTimeoutMillis: env.pgPoolIdleTimeoutMs,
    connectionTimeoutMillis: env.pgPoolConnectionTimeoutMs,
  });
  await db.checkConnectivity();

  // Idempotently seed teams/players for all configured simulated matches before serving traffic.
  const simulatorServices: Record<string, SimulatorService> = {};
  const schedulers: SimulatorScheduler[] = [];

  for (const matchId of SIMULATED_MATCH_IDS) {
    const initResult = await ensureMatchInitialized(db.prisma, matchId);
    console.log(
      `[server] Simulated match ready (id=${initResult.matchId}, createdInitialCycle=${initResult.createdInitialCycle})`,
    );

    // Keep background AI commentary & innings summaries scoped to the primary "demo" match
    // so "demo-2" cannot double background AI volume or starve "demo" under existing quotas.
    const isPrimaryDemo = matchId === DEMO_MATCH_ID;
    const autoRestartOnComplete =
      SIMULATED_MATCH_PRESETS[matchId]?.autoRestartOnComplete ?? true;
    const svc = new SimulatorService(
      db.prisma,
      matchId,
      {
        enabled: isPrimaryDemo ? env.aiCommentaryEnabled : false,
        maxAttempts: env.aiCommentaryMaxAttempts,
        maxPendingBacklog: env.aiCommentaryMaxPendingBacklog,
      },
      {
        enabled: isPrimaryDemo ? env.aiSummaryEnabled : false,
        maxAttempts: env.aiSummaryMaxAttempts,
      },
      {
        enabled: env.pushEnabled,
        maxAttempts: env.pushMaxAttempts,
        expiryMs: env.pushNotificationTtlSeconds * 1_000,
      },
      { autoRestartOnComplete },
    );
    await svc.recover();
    simulatorServices[matchId] = svc;

    if (env.simulatorEnabled) {
      schedulers.push(
        new SimulatorScheduler(db.prisma, svc, {
          matchId,
          intervalMs: env.simulatorIntervalMs,
          leaseDurationMs: env.simulatorLeaseDurationMs,
          leaseRenewIntervalMs: env.simulatorLeaseRenewIntervalMs,
        }),
      );
    }
  }
  const demoSimulatorService = simulatorServices[DEMO_MATCH_ID]!;

  // Optional distributed Redis Pub/Sub & rate limiting (explicitly enabled via REDIS_ENABLED=true).
  const redisManager = env.redisEnabled
    ? createRedisManager({
        enabled: true,
        url: env.redisUrl,
        keyPrefix: env.redisKeyPrefix,
        connectTimeoutMs: env.redisConnectTimeoutMs,
        reconnectMaxDelayMs: env.redisReconnectMaxDelayMs,
        rateLimitFailOpen: env.redisRateLimitFailOpen,
      })
    : null;
  if (redisManager) {
    // Fail fast on startup when distributed mode is enabled and Redis is unreachable.
    await redisManager.connect();
  } else {
    console.log('[redis] Disabled (single-instance local mode)');
  }

  const rateLimiter = redisManager
    ? createDistributedAuthRateLimiter(redisManager, {
        windowMs: env.authRateLimitWindowMs,
        maxIpRequests: env.authRateLimitMaxIp,
        maxLoginAccountRequests: env.authRateLimitMaxLoginAccount,
        maxConcurrentAuthOps: env.authMaxConcurrentBcrypt,
      })
    : createAuthRateLimiter({
        windowMs: env.authRateLimitWindowMs,
        maxIpRequests: env.authRateLimitMaxIp,
        maxLoginAccountRequests: env.authRateLimitMaxLoginAccount,
        maxConcurrentAuthOps: env.authMaxConcurrentBcrypt,
      });
  const chatPostRateLimiter = redisManager
    ? createRedisRateLimiter({
        redis: redisManager,
        namespace: 'chat-post',
        maxRequests: 5,
        windowMs: 10_000,
        keyStrategy: 'user',
        code: 'CHAT_RATE_LIMITED',
        message: 'Rate limit exceeded: max 5 messages per 10 seconds.',
      })
    : createChatRateLimiter();
  const chatReadRateLimiter = redisManager
    ? createRedisRateLimiter({
        redis: redisManager,
        namespace: 'chat-read',
        maxRequests: 120,
        windowMs: 60_000,
        keyStrategy: 'ip',
        code: 'CHAT_READ_RATE_LIMITED',
        message: 'Too many chat history requests. Please slow down.',
      })
    : createChatRateLimiter({
        maxRequests: 120,
        windowMs: 60_000,
        keyStrategy: 'ip',
        code: 'CHAT_READ_RATE_LIMITED',
        message: 'Too many chat history requests. Please slow down.',
      });
  const askRateLimiter = redisManager
    ? createRedisRateLimiter({
        redis: redisManager,
        namespace: 'ask',
        maxRequests: env.aiAskRateLimitPerIpPerMinute,
        windowMs: 60_000,
        keyStrategy: 'ip',
        code: 'ASK_RATE_LIMITED',
        message: 'Too many Ask the Match questions. Please wait a minute and try again.',
      })
    : createChatRateLimiter({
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
  const eventTransport = redisManager
    ? new RedisEventTransport(redisManager)
    : new InProcessEventTransport();
  const wsHub = new WebSocketHub(wsDataAccess, wsConfig, eventTransport);

  const aiConfig = createAiModerationConfig(env);
  const aiBudget = new DurableAiBudgetManager(db.prisma, {
    provider: aiConfig.provider,
    maxRequestsPerMinute: env.aiGlobalMaxRequestsPerMinute,
    maxRequestsPerDay: env.aiGlobalMaxRequestsPerDay,
    maxTokensPerMinute: env.aiGlobalMaxTokensPerMinute,
    maxTokensPerDay: env.aiGlobalMaxTokensPerDay,
    maxConcurrent: env.aiGlobalMaxConcurrent,
    interactiveReservedRpm: env.aiInteractiveReservedRpm,
    interactiveReservedRpd: env.aiInteractiveReservedRpd,
    interactiveReservedTpm: env.aiInteractiveReservedTpm,
    interactiveReservedTpd: env.aiInteractiveReservedTpd,
    interactiveReservedConcurrent: env.aiInteractiveReservedConcurrent,
  });
  // Reclaim any abandoned in-flight reservations conservatively as UNKNOWN & prune expired rows.
  const reclaimedCount = await aiBudget.reconcileAbandonedReservations();
  const prunedCount = await aiBudget.pruneExpired();
  const usageSnap = await aiBudget.snapshotAsync();
  console.log(
    `[ai-budget] durable=true provider=${usageSnap.provider} req24h=${usageSnap.requestsLastDay}/${usageSnap.maxRequestsPerDay} tokens24h=${usageSnap.tokensLastDay}/${usageSnap.maxTokensPerDay} active=${usageSnap.activeConcurrent}/${usageSnap.maxConcurrent} reclaimedAbandoned=${reclaimedCount} prunedExpired=${prunedCount}`,
  );

  const commentaryModel =
    env.aiProvider === 'groq' ? env.groqCommentaryModel : env.openRouterCommentaryModel;
  const askModel = env.aiProvider === 'groq' ? env.groqAskModel : env.openRouterAskModel;
  const summaryModel =
    env.aiProvider === 'groq' ? env.groqSummaryModel : env.openRouterSummaryModel;
  const backgroundRpm = Math.max(0, env.aiGlobalMaxRequestsPerMinute - env.aiInteractiveReservedRpm);
  const capacity = assessCommentaryCapacity({
    simulatorIntervalMs: env.simulatorIntervalMs,
    batchSize: env.aiCommentaryBatchSize,
    batchWaitMs: env.aiCommentaryBatchWaitMs,
    maxRequestsPerDay: env.aiGlobalMaxRequestsPerDay,
    maxTokensPerDay: env.aiGlobalMaxTokensPerDay,
    interactiveReservedRpd: env.aiInteractiveReservedRpd,
    interactiveReservedTpd: env.aiInteractiveReservedTpd,
    isReasoningModel: isReasoningModelName(commentaryModel),
    compactPrompt: true,
  });
  console.log(
    `[ai] provider=${aiConfig.provider} credentials=${aiConfig.apiKey ? 'configured' : 'MISSING'} modModel=${aiConfig.moderationModel || 'MISSING'} commModel=${commentaryModel || 'MISSING'} askModel=${askModel || 'MISSING'} summaryModel=${summaryModel || 'MISSING'} commEnabled=${env.aiCommentaryEnabled} summaryEnabled=${env.aiSummaryEnabled} bgMatchScope=${DEMO_MATCH_ID} secondaryMatch=${DEMO_MATCH_2_ID}(bgAi=paused) commBatchSize=${env.aiCommentaryBatchSize} effBatchSize=${capacity.effectiveBatchSize} commBatchWaitMs=${env.aiCommentaryBatchWaitMs} commMaxConcurrent=${env.aiCommentaryMaxConcurrent} commTimeoutMs=${env.aiCommentaryTimeoutMs} commMaxAttempts=${env.aiCommentaryMaxAttempts} globalRpm=${env.aiGlobalMaxRequestsPerMinute} bgRpmCap=${backgroundRpm} bgRpdCap=${capacity.backgroundRpdCap} bgTpdCap=${capacity.backgroundTpdCap} intResTpm=${env.aiInteractiveReservedTpm} intResConc=${env.aiInteractiveReservedConcurrent} estDailySummaries=${capacity.dailyInningsSummaries}`,
  );
  if (env.aiCommentaryEnabled && !capacity.supportsContinuousCoverage) {
    console.warn(
      `[ai-capacity] WARNING: configured quota covers ~${capacity.requestCoveragePct}% of daily non-interactive requests (${capacity.backgroundRpdCap}/${capacity.totalNonInteractiveReqs}, effBatch=${capacity.effectiveBatchSize}, incl. ~${capacity.dailyInningsSummaries} innings summaries) and ~${capacity.tokenCoveragePct}% of estimated daily tokens (${capacity.backgroundTpdCap}/${capacity.totalNonInteractiveTokens}) at ${env.simulatorIntervalMs}ms cadence. Min required: ~${capacity.requiredRpm} RPM, ${capacity.totalDailyRequestsRequired} RPD, ~${capacity.requiredTpm} TPM, ${capacity.totalDailyTokensRequired} TPD.`,
    );
  }

  const sharedAiClient = createAiClient(aiConfig);
  const commentaryService = createCommentaryService({
    client: sharedAiClient,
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
      maxAttempts: env.aiCommentaryMaxAttempts,
      maxPendingBacklog: env.aiCommentaryMaxPendingBacklog,
      matchId: DEMO_MATCH_ID,
    },
    (event) => {
      wsHub.publishCommentary(event);
    },
  );
  const summaryService = createInningsSummaryService({
    client: sharedAiClient,
    model: summaryModel,
    timeoutMs: env.aiSummaryTimeoutMs,
    budget: aiBudget,
  });
  const summaryWorker = new AiInningsSummaryWorker(
    db.prisma,
    summaryService,
    {
      enabled: env.aiSummaryEnabled,
      hasCredentialsAndModel: Boolean(aiConfig.apiKey && summaryModel),
      pollIntervalMs: env.aiSummaryPollIntervalMs,
      leaseMs: env.aiSummaryLeaseMs,
    },
    (event) => {
      wsHub.publishInningsSummary(event);
    },
  );

  const pushConfigured = Boolean(
    env.pushEnabled && env.vapidPublicKey && env.vapidPrivateKey && env.vapidSubject,
  );
  const pushWorker = pushConfigured
    ? new PushNotificationWorker(
        db.prisma,
        createWebPushSender({
          vapidPublicKey: env.vapidPublicKey,
          vapidPrivateKey: env.vapidPrivateKey,
          vapidSubject: env.vapidSubject,
        }),
        {
          enabled: env.pushEnabled,
          configured: true,
          concurrency: env.pushWorkerConcurrency,
          requestTimeoutMs: env.pushRequestTimeoutMs,
          ttlSeconds: env.pushNotificationTtlSeconds,
          leaseMs: env.pushJobLeaseMs,
        },
      )
    : null;
  console.log(
    `[push] enabled=${env.pushEnabled} configured=${pushConfigured} concurrency=${env.pushWorkerConcurrency} ttlSec=${env.pushNotificationTtlSeconds}`,
  );

  const app = createApp({
    prisma: db.prisma,
    env,
    rateLimiter,
    chatPostRateLimiter,
    chatReadRateLimiter,
    askRateLimiter,
    redis: redisManager ?? undefined,
    aiBudget,
    getCommentaryStatus: () => commentaryWorker.getStatus(),
    onChatMessageCommitted: (event) => {
      wsHub.publishChatMessage(event);
    },
    demoSimulatorService,
    simulatorServices,
  });
  const server = createServer(app);

  for (const [matchId, svc] of Object.entries(simulatorServices)) {
    await wsHub.attachSimulator(matchId, svc);
  }
  await wsHub.startTransport();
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
    await Promise.allSettled(schedulers.map((s) => s.stop()));
    if (pushWorker) {
      await pushWorker.stop();
    }
    await summaryWorker.stop();
    await commentaryWorker.stop();
    await wsServer.close();
    if (redisManager) {
      await redisManager.close();
    }
    rateLimiter.close();
    chatPostRateLimiter.close();
    chatReadRateLimiter.close();
    askRateLimiter.close();
    aiBudget.close();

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
    if (schedulers.length > 0) {
      for (const s of schedulers) {
        s.start();
      }
    } else {
      console.log('[server] Background simulator disabled via SIMULATOR_ENABLED=false');
    }
    commentaryWorker.start();
    summaryWorker.start();
    pushWorker?.start();
    console.log(`[commentary-worker] status=${commentaryWorker.getWorkerState()}`);
  });
}

main().catch((err) => {
  console.error('[server] Failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
