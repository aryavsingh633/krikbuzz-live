import { createServer } from 'node:http';
import { createApp } from './app.js';
import { parseEnv } from './config/env.js';
import { createDatabase } from './db/prisma.js';
import { createAuthRateLimiter } from './middleware/auth-rate-limit.js';
import { createAiModerationConfig } from './modules/ai/index.js';
import { createChatRateLimiter } from './modules/chat/index.js';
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

  const demoSimulatorService = new SimulatorService(db.prisma, DEMO_MATCH_ID);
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
  console.log(
    `[ai] Moderation provider=${aiConfig.provider} model=${aiConfig.moderationModel || 'MISSING'} credentials=${aiConfig.apiKey ? 'configured' : 'MISSING'} timeoutMs=${aiConfig.moderationTimeoutMs} maxConcurrent=${aiConfig.moderationMaxConcurrent} maxRpm=${aiConfig.moderationMaxRequestsPerMinute}`,
  );

  const app = createApp({
    prisma: db.prisma,
    env,
    rateLimiter,
    chatPostRateLimiter,
    chatReadRateLimiter,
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

    // Ordered shutdown: stop new simulator ticks -> stop WS upgrades/timers/sockets ->
    // close rate limiter & HTTP server -> disconnect PostgreSQL.
    if (scheduler) {
      await scheduler.stop();
    }
    await wsServer.close();
    rateLimiter.close();
    chatPostRateLimiter.close();
    chatReadRateLimiter.close();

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
  });
}

main().catch((err) => {
  console.error('[server] Failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
