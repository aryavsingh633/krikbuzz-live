import express, { type NextFunction, type Request, type Response } from 'express';
import type { AppEnv } from './config/env.js';
import type { PrismaClient } from './generated/prisma/client.js';
import {
  createAuthRateLimiter,
  type AuthRateLimiter,
} from './middleware/auth-rate-limit.js';
import { createAuthenticate } from './middleware/authenticate.js';
import { authorize } from './middleware/authorize.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createAuthService } from './modules/auth/auth.service.js';
import { createMatchesRouter } from './modules/matches/matches.routes.js';
import { createMatchesService } from './modules/matches/matches.service.js';
import { createLeaderboardRouter, createLeaderboardService } from './modules/leaderboard/index.js';
import { createPredictionsRouter, createPredictionsService } from './modules/predictions/index.js';
import { DEMO_MATCH_ID, SimulatorService } from './modules/simulator/index.js';
import { AppError } from './utils/errors.js';

export interface CreateAppOptions {
  prisma?: PrismaClient;
  env?: Pick<
    AppEnv,
    | 'jwtSecret'
    | 'jwtExpiresIn'
    | 'jwtIssuer'
    | 'jwtAudience'
    | 'bcryptRounds'
    | 'trustProxy'
    | 'authRateLimitWindowMs'
    | 'authRateLimitMaxIp'
    | 'authRateLimitMaxLoginAccount'
    | 'authMaxConcurrentBcrypt'
  >;
  rateLimiter?: AuthRateLimiter;
  /** Optional shared SimulatorService for the demo match (ensures API & scheduler share cache). */
  demoSimulatorService?: SimulatorService;
}

/**
 * Builds the Express app without calling app.listen() so automated tests
 * can mount isolated HTTP servers on ephemeral ports.
 */
export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  // Default false blocks spoofed X-Forwarded-For headers; enable explicit hop count behind Nginx.
  app.set('trust proxy', options.env?.trustProxy ?? false);

  // Bound JSON payloads to reduce accidental memory abuse.
  app.use(express.json({ limit: '64kb' }));

  // Official evaluator health contract — must return exactly {"status":"ok"}.
  app.get('/api/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' });
  });

  if (options.prisma && options.env) {
    const prisma = options.prisma;
    const jwtConfig = {
      secret: options.env.jwtSecret,
      expiresIn: options.env.jwtExpiresIn,
      issuer: options.env.jwtIssuer,
      audience: options.env.jwtAudience,
    };
    const authService = createAuthService(
      prisma,
      jwtConfig,
      options.env.bcryptRounds,
    );
    const authenticate = createAuthenticate(prisma, jwtConfig);
    const rateLimiter =
      options.rateLimiter ??
      createAuthRateLimiter({
        windowMs: options.env.authRateLimitWindowMs,
        maxIpRequests: options.env.authRateLimitMaxIp,
        maxLoginAccountRequests: options.env.authRateLimitMaxLoginAccount,
        maxConcurrentAuthOps: options.env.authMaxConcurrentBcrypt,
      });

    app.use(
      '/api/auth',
      createAuthRouter({
        authService,
        authenticate,
        signupRateLimit: rateLimiter.signup,
        loginRateLimit: rateLimiter.login,
      }),
    );

    const simulatorServices = new Map<string, SimulatorService>();
    if (options.demoSimulatorService) {
      simulatorServices.set(DEMO_MATCH_ID, options.demoSimulatorService);
    }
    const getSimulatorService = (matchId: string) => {
      let existing = simulatorServices.get(matchId);
      if (!existing) {
        existing = new SimulatorService(prisma, matchId);
        simulatorServices.set(matchId, existing);
      }
      return existing;
    };

    const matchesService = createMatchesService(prisma, getSimulatorService);
    const predictionsService = createPredictionsService(prisma);
    const leaderboardService = createLeaderboardService(prisma);
    app.use(
      '/api/matches',
      createMatchesRouter({
        matchesService,
        authenticate,
        authorizeAdmin: authorize('ADMIN'),
      }),
    );
    app.use(
      '/api/matches',
      createPredictionsRouter({
        predictionsService,
        authenticate,
        authorizeParticipant: authorize('FAN', 'ADMIN'),
      }),
    );
    app.use('/api/matches', createLeaderboardRouter(leaderboardService));
  }

  // Explicit 404 for unknown routes.
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
  });

  // Centralized safe error handler — never leaks stack traces, SQL errors, or secrets.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }

    if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      err.type === 'entity.parse.failed'
    ) {
      res.status(400).json({ error: 'Invalid JSON request body', code: 'INVALID_JSON' });
      return;
    }

    if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      err.type === 'entity.too.large'
    ) {
      res.status(413).json({ error: 'Request payload too large', code: 'PAYLOAD_TOO_LARGE' });
      return;
    }

    if (
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof err.status === 'number' &&
      err.status >= 400 &&
      err.status < 500
    ) {
      res.status(err.status).json({ error: 'Bad request', code: 'BAD_REQUEST' });
      return;
    }

    console.error('[error]', err instanceof Error ? err.message : 'Unexpected error');
    res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
  });

  return app;
}
