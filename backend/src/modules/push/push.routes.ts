import { Router, type NextFunction, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import {
  deleteUserPushSubscription,
  listUserPushSubscriptions,
  updateUserPushPreference,
  upsertUserPushSubscription,
} from './push.repository.js';
import {
  validatePushPreferenceBody,
  validatePushSubscriptionBody,
  validateSubscriptionIdParam,
} from './push.validation.js';

export interface CreatePushRouterOptions {
  prisma: PrismaClient;
  enabled: boolean;
  vapidPublicKey: string;
  authenticate: (req: Request, res: Response, next: NextFunction) => void;
  writeRateLimit?: (req: Request, res: Response, next: NextFunction) => void;
  readRateLimit?: (req: Request, res: Response, next: NextFunction) => void;
}

/**
 * Push notification config & authenticated subscription management endpoints:
 * - GET    /api/push/config
 * - GET    /api/push/subscriptions
 * - POST   /api/push/subscriptions
 * - DELETE /api/push/subscriptions/:id
 * - PATCH  /api/push/subscriptions/:id/preferences
 */
export function createPushRouter(options: CreatePushRouterOptions): Router {
  const router = Router();
  router.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  const readGuards: Array<(req: Request, res: Response, next: NextFunction) => void> = [];
  if (options.readRateLimit) readGuards.push(options.readRateLimit);
  const writeGuards: Array<(req: Request, res: Response, next: NextFunction) => void> = [];
  if (options.writeRateLimit) writeGuards.push(options.writeRateLimit);

  // Public config endpoint — exposes ONLY enabled flag + public VAPID key (never private key!).
  router.get('/config', ...readGuards, (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      enabled: Boolean(options.enabled && options.vapidPublicKey),
      vapidPublicKey: options.enabled ? options.vapidPublicKey || null : null,
    });
  });

  router.get(
    '/subscriptions',
    options.authenticate,
    ...readGuards,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id;
        if (!userId) throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
        const subscriptions = await listUserPushSubscriptions(options.prisma, userId);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({ subscriptions });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/subscriptions',
    options.authenticate,
    ...writeGuards,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id;
        if (!userId) throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
        if (!options.enabled || !options.vapidPublicKey) {
          throw new AppError(503, 'Push notifications are currently disabled', 'PUSH_DISABLED');
        }
        const input = validatePushSubscriptionBody(req.body);
        const subscription = await upsertUserPushSubscription(options.prisma, userId, input);
        res.status(201).json({ subscription });
      } catch (err) {
        next(err);
      }
    },
  );

  router.delete(
    '/subscriptions/:id',
    options.authenticate,
    ...writeGuards,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id;
        if (!userId) throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
        const id = validateSubscriptionIdParam(req.params.id);
        const deleted = await deleteUserPushSubscription(options.prisma, userId, id);
        if (!deleted) {
          throw new AppError(404, 'Push subscription not found', 'SUBSCRIPTION_NOT_FOUND');
        }
        res.status(200).json({ deleted: true, id });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/subscriptions/:id/preferences',
    options.authenticate,
    ...writeGuards,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = req.user?.id;
        if (!userId) throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
        const id = validateSubscriptionIdParam(req.params.id);
        const { matchId, enabled } = validatePushPreferenceBody(req.body);
        const updated = await updateUserPushPreference(
          options.prisma,
          userId,
          id,
          matchId,
          enabled,
        );
        if (!updated) {
          throw new AppError(404, 'Push subscription not found', 'SUBSCRIPTION_NOT_FOUND');
        }
        res.status(200).json({ subscription: updated });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
