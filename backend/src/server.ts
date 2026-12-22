import { createServer } from 'node:http';
import { createApp } from './app.js';
import { parseEnv } from './config/env.js';
import { createDatabase } from './db/prisma.js';
import { createAuthRateLimiter } from './middleware/auth-rate-limit.js';
import {
  DEMO_MATCH_ID,
  ensureMatchInitialized,
  SimulatorScheduler,
  SimulatorService,
} from './modules/simulator/index.js';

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

  const app = createApp({
    prisma: db.prisma,
    env,
    rateLimiter,
    demoSimulatorService,
  });
  const server = createServer(app);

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

    // Stop scheduling new deliveries & wait for in-flight tx + release lease first.
    if (scheduler) {
      await scheduler.stop();
    }
    rateLimiter.close();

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
