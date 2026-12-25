import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { createPredictionsController } from './predictions.controller.js';
import type { PredictionsService } from './predictions.service.js';

export interface PredictionsRouterDeps {
  predictionsService: PredictionsService;
  authenticate: RequestHandler;
  /** Explicitly permits both FAN and ADMIN accounts (per docs/api-contract.md §1.6). */
  authorizeParticipant: RequestHandler;
  /** Optional distributed Redis-backed rate limiters injected in multi-instance mode. */
  submitRateLimit?: RequestHandler;
  readRateLimit?: RequestHandler;
}

/**
 * Bounded in-memory per-user rolling rate limiter.
 * Separate instances are mounted for POST submissions vs GET reads so automatic frontend
 * eligibility/history refreshes can never exhaust a fan's prediction submission allowance.
 */
export function createPredictionRateLimiter(
  maxRequests: number,
  windowMs: number,
  label: string,
): RequestHandler {
  const MAX_KEYS = 10_000;
  const buckets = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.user?.id ?? req.ip ?? 'unknown';
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = buckets.get(key) ?? [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((active[0]! + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Too many prediction ${label} requests. Please slow down.`,
        code: 'RATE_LIMIT_EXCEEDED',
      });
      return;
    }

    if (!buckets.has(key) && buckets.size >= MAX_KEYS) {
      // Prune expired buckets first; fall back to oldest-key eviction to keep RAM bounded.
      for (const [k, tsList] of buckets) {
        if (tsList.every((ts) => ts <= cutoff)) {
          buckets.delete(k);
        }
      }
      if (buckets.size >= MAX_KEYS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
    }
    active.push(now);
    buckets.set(key, active);
    next();
  };
}

export function createPredictionsRouter(deps: PredictionsRouterDeps): Router {
  const router = Router();
  const controller = createPredictionsController(deps.predictionsService);
  // Separate pools: 30 submissions/min vs 120 personal reads/min per authenticated user.
  const submitLimiter = deps.submitRateLimit ?? createPredictionRateLimiter(30, 60_000, 'submission');
  const readLimiter = deps.readRateLimit ?? createPredictionRateLimiter(120, 60_000, 'read');

  router.post(
    '/:id/predictions',
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    deps.authenticate,
    deps.authorizeParticipant,
    submitLimiter,
    controller.submit,
  );
  router.get(
    '/:id/predictions/me',
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    deps.authenticate,
    deps.authorizeParticipant,
    readLimiter,
    controller.getMine,
  );

  return router;
}
