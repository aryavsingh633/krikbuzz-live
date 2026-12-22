import { createServer } from 'node:http';
import { createApp } from './app.js';
import { parseEnv } from './config/env.js';
import { createDatabase } from './db/prisma.js';
import { createAuthRateLimiter } from './middleware/auth-rate-limit.js';

async function main() {
  const env = parseEnv(process.env);
  const db = createDatabase(env.databaseUrl);
  const rateLimiter = createAuthRateLimiter({
    windowMs: env.authRateLimitWindowMs,
    maxIpRequests: env.authRateLimitMaxIp,
    maxLoginAccountRequests: env.authRateLimitMaxLoginAccount,
    maxConcurrentAuthOps: env.authMaxConcurrentBcrypt,
  });
  const app = createApp({ prisma: db.prisma, env, rateLimiter });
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
  });
}

main().catch((err) => {
  console.error('[server] Failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
