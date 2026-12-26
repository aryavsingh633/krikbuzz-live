import express, { type NextFunction, type Request, type Response } from 'express';
import type { AppEnv } from './config/env.js';
import type { PrismaClient } from './generated/prisma/client.js';
import {
  createAuthRateLimiter,
  type AuthRateLimiter,
} from './middleware/auth-rate-limit.js';
import { createAuthenticate } from './middleware/authenticate.js';
import { authorize } from './middleware/authorize.js';
import {
  createAiClient,
  createAiModerationConfig,
  DurableAiBudgetManager,
  type AiQuotaController,
} from './modules/ai/index.js';
import {
  createAskIntentClassifier,
  createAskRouter,
  createAskService,
  type AskIntentClassifier,
} from './modules/ask/index.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createAuthService } from './modules/auth/auth.service.js';
import {
  createChatModerator,
  createChatRateLimiter,
  createChatRouter,
  createChatService,
  type ChatBroadcastEvent,
  type ChatModerator,
  type ChatRateLimiter,
} from './modules/chat/index.js';
import {
  createCommentaryRouter,
  type CommentaryRuntimeStatus,
} from './modules/commentary/index.js';
import { createInningsSummaryRouter } from './modules/innings-summary/index.js';
import { createMatchesRouter } from './modules/matches/matches.routes.js';
import { createMatchesService } from './modules/matches/matches.service.js';
import { createLeaderboardRouter, createLeaderboardService } from './modules/leaderboard/index.js';
import { createPredictionsRouter, createPredictionsService } from './modules/predictions/index.js';
import { createPushRouter } from './modules/push/index.js';
import {
  createDistributedAuthRateLimiter,
  createRedisRateLimiter,
  type RedisManager,
} from './modules/redis/index.js';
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
  > &
    Partial<
      Pick<
        AppEnv,
        | 'aiProvider'
        | 'groqApiKey'
        | 'groqBaseUrl'
        | 'groqModerationModel'
        | 'groqCommentaryModel'
        | 'groqAskModel'
        | 'openRouterApiKey'
        | 'openRouterBaseUrl'
        | 'openRouterModerationModel'
        | 'openRouterCommentaryModel'
        | 'openRouterAskModel'
        | 'aiModerationTimeoutMs'
        | 'aiModerationMaxConcurrent'
        | 'aiModerationMaxRequestsPerMinute'
        | 'aiGlobalMaxRequestsPerMinute'
        | 'aiGlobalMaxRequestsPerDay'
        | 'aiGlobalMaxTokensPerMinute'
        | 'aiGlobalMaxTokensPerDay'
        | 'aiGlobalMaxConcurrent'
        | 'aiInteractiveReservedRpm'
        | 'aiInteractiveReservedRpd'
        | 'aiInteractiveReservedTpm'
        | 'aiInteractiveReservedTpd'
        | 'aiInteractiveReservedConcurrent'
        | 'aiAskTimeoutMs'
        | 'aiAskMaxConcurrentGlobal'
        | 'aiAskMaxConcurrentPerIp'
        | 'aiAskRateLimitPerIpPerMinute'
        | 'aiSummaryEnabled'
        | 'aiSummaryMaxAttempts'
        | 'pushEnabled'
        | 'vapidPublicKey'
        | 'pushMaxAttempts'
        | 'pushNotificationTtlSeconds'
      >
    >;
  rateLimiter?: AuthRateLimiter;
  simulateRateLimiter?: ChatRateLimiter;
  chatPostRateLimiter?: ChatRateLimiter;
  chatReadRateLimiter?: ChatRateLimiter;
  askRateLimiter?: ChatRateLimiter;
  /** Optional distributed Redis manager enabling shared Lua rate limits & readiness checks. */
  redis?: RedisManager;
  aiBudget?: AiQuotaController;
  chatModerator?: ChatModerator;
  askIntentClassifier?: AskIntentClassifier;
  getCommentaryStatus?: () => Promise<CommentaryRuntimeStatus>;
  onChatMessageCommitted?: (event: ChatBroadcastEvent) => void;
  /** Optional shared SimulatorService for the demo match (ensures API & scheduler share cache). */
  demoSimulatorService?: SimulatorService;
  /** Optional map of pre-initialized SimulatorService instances keyed by match ID. */
  simulatorServices?: Record<string, SimulatorService>;
}

/**
 * Builds the Express app without calling app.listen() so automated tests
 * can mount isolated HTTP servers on ephemeral ports.
 */
export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  // Default false blocks spoofed X-Forwarded-For headers; enable explicit hop count behind Nginx.
  app.set('trust proxy', options.env?.trustProxy ?? false);

  // Baseline HTTP security headers (HSTS/CSP/Permissions-Policy are configured at Nginx after TLS).
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Bound JSON payloads to reduce accidental memory abuse.
  app.use(express.json({ limit: '64kb' }));

  // Official evaluator health contract — must return exactly {"status":"ok"}.
  app.get('/api/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' });
  });

  // Operational readiness endpoint reporting PostgreSQL + distributed Redis transport health.
  // Returns 503 whenever DB is down OR distributed mode is enabled and Redis is unhealthy.
  if (options.prisma) {
    const prismaRef = options.prisma;
    const redisRef = options.redis;
    app.get('/api/health/ready', async (_req: Request, res: Response) => {
      let dbOk: boolean;
      try {
        await prismaRef.$queryRaw`SELECT 1`;
        dbOk = true;
      } catch {
        dbOk = false;
      }
      const redisStatus = redisRef?.getStatus() ?? {
        enabled: false,
        healthy: true,
        publisherReady: false,
        subscriberReady: false,
        lastError: null,
      };
      const ready = dbOk && (!redisStatus.enabled || redisStatus.healthy);
      res.status(ready ? 200 : 503).json({
        status: ready ? 'ready' : 'degraded',
        db: dbOk ? 'ok' : 'unavailable',
        redis: redisStatus.enabled ? (redisStatus.healthy ? 'ok' : 'unavailable') : 'disabled',
      });
    });
  }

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
      (options.redis
        ? createDistributedAuthRateLimiter(options.redis, {
            windowMs: options.env.authRateLimitWindowMs,
            maxIpRequests: options.env.authRateLimitMaxIp,
            maxLoginAccountRequests: options.env.authRateLimitMaxLoginAccount,
            maxConcurrentAuthOps: options.env.authMaxConcurrentBcrypt,
          })
        : createAuthRateLimiter({
            windowMs: options.env.authRateLimitWindowMs,
            maxIpRequests: options.env.authRateLimitMaxIp,
            maxLoginAccountRequests: options.env.authRateLimitMaxLoginAccount,
            maxConcurrentAuthOps: options.env.authMaxConcurrentBcrypt,
          }));

    app.use(
      '/api/auth',
      (_req: Request, res: Response, next: NextFunction) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
      },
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
    if (options.simulatorServices) {
      for (const [id, svc] of Object.entries(options.simulatorServices)) {
        simulatorServices.set(id, svc);
      }
    }
    const getSimulatorService = (matchId: string) => {
      let existing = simulatorServices.get(matchId);
      if (!existing) {
        existing = new SimulatorService(
          prisma,
          matchId,
          undefined,
          {
            enabled: options.env?.aiSummaryEnabled ?? true,
            maxAttempts: options.env?.aiSummaryMaxAttempts ?? 3,
          },
          {
            enabled: options.env?.pushEnabled ?? false,
            maxAttempts: options.env?.pushMaxAttempts ?? 3,
            expiryMs: (options.env?.pushNotificationTtlSeconds ?? 180) * 1_000,
          },
        );
        simulatorServices.set(matchId, existing);
      }
      return existing;
    };

    const matchesService = createMatchesService(prisma, getSimulatorService);
    const predictionsService = createPredictionsService(prisma);
    const leaderboardService = createLeaderboardService(prisma);
    const simulateRateLimiter =
      options.simulateRateLimiter ??
      (options.redis
        ? createRedisRateLimiter({
            redis: options.redis,
            namespace: 'simulate',
            maxRequests: 30,
            windowMs: 60_000,
            keyStrategy: 'user',
            code: 'SIMULATE_RATE_LIMITED',
            message: 'Too many manual simulation requests. Please wait before trying again.',
          })
        : createChatRateLimiter({
            maxRequests: 30,
            windowMs: 60_000,
            keyStrategy: 'user',
            code: 'SIMULATE_RATE_LIMITED',
            message: 'Too many manual simulation requests. Please wait before trying again.',
          }));
    const predSubmitLimiter = options.redis
      ? createRedisRateLimiter({
          redis: options.redis,
          namespace: 'pred-submit',
          maxRequests: 30,
          windowMs: 60_000,
          keyStrategy: 'user',
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many prediction submission requests. Please slow down.',
        })
      : undefined;
    const predReadLimiter = options.redis
      ? createRedisRateLimiter({
          redis: options.redis,
          namespace: 'pred-read',
          maxRequests: 120,
          windowMs: 60_000,
          keyStrategy: 'user',
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many prediction read requests. Please slow down.',
        })
      : undefined;
    app.use(
      '/api/matches',
      createMatchesRouter({
        matchesService,
        authenticate,
        authorizeAdmin: authorize('ADMIN'),
        simulateRateLimit: simulateRateLimiter.middleware,
      }),
    );
    app.use(
      '/api/matches',
      createPredictionsRouter({
        predictionsService,
        authenticate,
        authorizeParticipant: authorize('FAN', 'ADMIN'),
        submitRateLimit: predSubmitLimiter?.middleware,
        readRateLimit: predReadLimiter?.middleware,
      }),
    );
    app.use('/api/matches', createLeaderboardRouter(leaderboardService));

    const aiProvider = options.env.aiProvider ?? 'openrouter';
    const aiConfig = createAiModerationConfig({
      aiProvider,
      groqApiKey: options.env.groqApiKey ?? '',
      groqBaseUrl: options.env.groqBaseUrl ?? 'https://api.groq.com/openai/v1',
      groqModerationModel: options.env.groqModerationModel ?? '',
      openRouterApiKey: options.env.openRouterApiKey ?? '',
      openRouterBaseUrl: options.env.openRouterBaseUrl ?? 'https://openrouter.ai/api/v1',
      openRouterModerationModel: options.env.openRouterModerationModel ?? '',
      aiModerationTimeoutMs: options.env.aiModerationTimeoutMs ?? 10_000,
      aiModerationMaxConcurrent: options.env.aiModerationMaxConcurrent ?? (aiProvider === 'groq' ? 2 : 8),
      aiModerationMaxRequestsPerMinute:
        options.env.aiModerationMaxRequestsPerMinute ?? (aiProvider === 'groq' ? 25 : 120),
    });
    const aiBudget: AiQuotaController =
      options.aiBudget ??
      new DurableAiBudgetManager(
        prisma,
        {
          provider: aiConfig.provider,
          maxRequestsPerMinute:
            options.env.aiGlobalMaxRequestsPerMinute ?? (aiProvider === 'groq' ? 25 : 120),
          maxRequestsPerDay:
            options.env.aiGlobalMaxRequestsPerDay ?? (aiProvider === 'groq' ? 900 : 10_000),
          maxTokensPerMinute:
            options.env.aiGlobalMaxTokensPerMinute ?? (aiProvider === 'groq' ? 7_000 : 100_000),
          maxTokensPerDay:
            options.env.aiGlobalMaxTokensPerDay ?? (aiProvider === 'groq' ? 180_000 : 5_000_000),
          maxConcurrent: options.env.aiGlobalMaxConcurrent ?? (aiProvider === 'groq' ? 2 : 8),
          interactiveReservedRpm:
            options.env.aiInteractiveReservedRpm ?? (aiProvider === 'groq' ? 10 : 30),
          interactiveReservedRpd:
            options.env.aiInteractiveReservedRpd ?? (aiProvider === 'groq' ? 300 : 2_000),
          interactiveReservedTpm:
            options.env.aiInteractiveReservedTpm ?? (aiProvider === 'groq' ? 1_500 : 15_000),
          interactiveReservedTpd:
            options.env.aiInteractiveReservedTpd ?? (aiProvider === 'groq' ? 40_000 : 500_000),
          interactiveReservedConcurrent:
            options.env.aiInteractiveReservedConcurrent ?? (aiProvider === 'groq' ? 1 : 2),
        },
        // Timer disabled inside createApp() so test servers never leak handles;
        // server.ts owns the scheduled hourly retention pruner.
        { pruneIntervalMs: 0 },
      );
    const sharedAiClient = createAiClient(aiConfig);
    const chatModerator =
      options.chatModerator ??
      createChatModerator({
        client: sharedAiClient,
        provider: aiConfig.provider,
        model: aiConfig.moderationModel,
        timeoutMs: aiConfig.moderationTimeoutMs,
        maxConcurrent: aiConfig.moderationMaxConcurrent,
        maxRequestsPerMinute: aiConfig.moderationMaxRequestsPerMinute,
        budget: aiBudget,
      });
    const chatPostRateLimiter =
      options.chatPostRateLimiter ??
      (options.redis
        ? createRedisRateLimiter({
            redis: options.redis,
            namespace: 'chat-post',
            maxRequests: 5,
            windowMs: 10_000,
            keyStrategy: 'user',
            code: 'CHAT_RATE_LIMITED',
            message: 'Rate limit exceeded: max 5 messages per 10 seconds.',
          })
        : createChatRateLimiter());
    const chatReadRateLimiter =
      options.chatReadRateLimiter ??
      (options.redis
        ? createRedisRateLimiter({
            redis: options.redis,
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
          }));
    const chatService = createChatService({
      prisma,
      moderator: chatModerator,
      onMessageCommitted: options.onChatMessageCommitted,
    });
    app.use(
      '/api/matches',
      createChatRouter({
        chatService,
        authenticate,
        authorizeParticipant: authorize('FAN', 'ADMIN'),
        postRateLimit: chatPostRateLimiter.middleware,
        readRateLimit: chatReadRateLimiter.middleware,
      }),
    );

    // Public commentary catch-up & accurate status endpoint for reconnect recovery.
    app.use(
      '/api/matches',
      createCommentaryRouter({
        prisma,
        getStatus: options.getCommentaryStatus,
      }),
    );

    // Public read-only AI innings summary endpoint (current & historical match cycles).
    const summaryReadLimiter = options.redis
      ? createRedisRateLimiter({
          redis: options.redis,
          namespace: 'summary-read',
          maxRequests: 120,
          windowMs: 60_000,
          keyStrategy: 'ip',
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many innings summary requests. Please slow down.',
        })
      : undefined;
    app.use(
      '/api/matches',
      createInningsSummaryRouter({
        prisma,
        readRateLimit: summaryReadLimiter?.middleware,
      }),
    );

    // Public grounded Ask the Match endpoint protected by per-IP rate & concurrency caps.
    const askModel =
      aiProvider === 'groq'
        ? (options.env.groqAskModel ?? '')
        : (options.env.openRouterAskModel ?? '');
    const askClassifier =
      options.askIntentClassifier ??
      createAskIntentClassifier({
        client: sharedAiClient,
        model: askModel,
        timeoutMs: options.env.aiAskTimeoutMs ?? 10_000,
        budget: aiBudget,
      });
    const askService = createAskService(prisma, askClassifier);
    const askRateLimiter =
      options.askRateLimiter ??
      (options.redis
        ? createRedisRateLimiter({
            redis: options.redis,
            namespace: 'ask',
            maxRequests: options.env.aiAskRateLimitPerIpPerMinute ?? 10,
            windowMs: 60_000,
            keyStrategy: 'ip',
            code: 'ASK_RATE_LIMITED',
            message: 'Too many Ask the Match questions. Please wait a minute and try again.',
          })
        : createChatRateLimiter({
            maxRequests: options.env.aiAskRateLimitPerIpPerMinute ?? 10,
            windowMs: 60_000,
            keyStrategy: 'ip',
            code: 'ASK_RATE_LIMITED',
            message: 'Too many Ask the Match questions. Please wait a minute and try again.',
          }));
    app.use(
      '/api/matches',
      createAskRouter({
        askService,
        rateLimit: askRateLimiter.middleware,
        maxConcurrentGlobal:
          options.env.aiAskMaxConcurrentGlobal ?? (aiProvider === 'groq' ? 2 : 10),
        maxConcurrentPerIp: options.env.aiAskMaxConcurrentPerIp ?? 2,
      }),
    );

    // Web Push config & authenticated subscription management (B1).
    const pushWriteLimiter = options.redis
      ? createRedisRateLimiter({
          redis: options.redis,
          namespace: 'push-write',
          maxRequests: 30,
          windowMs: 60_000,
          keyStrategy: 'user',
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many push subscription updates. Please slow down.',
        })
      : createChatRateLimiter({
          maxRequests: 30,
          windowMs: 60_000,
          keyStrategy: 'user',
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many push subscription updates. Please slow down.',
        });
    const pushReadLimiter = options.redis
      ? createRedisRateLimiter({
          redis: options.redis,
          namespace: 'push-read',
          maxRequests: 120,
          windowMs: 60_000,
          keyStrategy: 'ip',
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many push config/list requests. Please slow down.',
        })
      : createChatRateLimiter({
          maxRequests: 120,
          windowMs: 60_000,
          keyStrategy: 'ip',
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many push config/list requests. Please slow down.',
        });
    app.use(
      '/api/push',
      createPushRouter({
        prisma,
        enabled: options.env.pushEnabled ?? false,
        vapidPublicKey: options.env.vapidPublicKey ?? '',
        authenticate,
        writeRateLimit: pushWriteLimiter.middleware,
        readRateLimit: pushReadLimiter.middleware,
      }),
    );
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
