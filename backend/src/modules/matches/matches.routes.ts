import { Router, type RequestHandler } from 'express';
import { createMatchesController } from './matches.controller.js';
import type { MatchesService } from './matches.service.js';

export interface MatchesRouterDeps {
  matchesService: MatchesService;
  authenticate: RequestHandler;
  authorizeAdmin: RequestHandler;
  /** Bounded rolling-window limiter protecting admin manual simulation steps. */
  simulateRateLimit?: RequestHandler;
}

export function createMatchesRouter(deps: MatchesRouterDeps): Router {
  const router = Router();
  const controller = createMatchesController(deps.matchesService);

  router.get('/', controller.listMatches);
  router.get('/:id/scorecard', controller.getScorecard);
  router.get('/:id/analytics', controller.getAnalytics);
  router.get('/:id/balls', controller.getBalls);
  // Restricted strictly to ADMIN via server-side RBAC middleware + bounded rate limiter.
  if (deps.simulateRateLimit) {
    router.post(
      '/:id/simulate',
      deps.authenticate,
      deps.authorizeAdmin,
      deps.simulateRateLimit,
      controller.simulate,
    );
  } else {
    router.post('/:id/simulate', deps.authenticate, deps.authorizeAdmin, controller.simulate);
  }

  return router;
}
