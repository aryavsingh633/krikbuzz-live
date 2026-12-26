import type { Request, Response } from 'express';
import type { MatchesService } from './matches.service.js';
import {
  validateCycleQuery,
  validateMatchIdParam,
  validateSimulateBody,
  validateSinceQuery,
} from './matches.validation.js';

export function createMatchesController(matchesService: MatchesService) {
  return {
    async listMatches(_req: Request, res: Response): Promise<void> {
      const matches = await matchesService.listMatches();
      res.status(200).json({ matches });
    },

    async getScorecard(req: Request, res: Response): Promise<void> {
      const matchId = validateMatchIdParam(req.params.id);
      const scorecard = await matchesService.getScorecard(matchId);
      res.status(200).json(scorecard);
    },

    async getAnalytics(req: Request, res: Response): Promise<void> {
      const matchId = validateMatchIdParam(req.params.id);
      const cycle = validateCycleQuery(req.query.cycle);
      const analytics = await matchesService.getAnalytics(matchId, cycle);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(analytics);
    },

    async getBalls(req: Request, res: Response): Promise<void> {
      const matchId = validateMatchIdParam(req.params.id);
      const since = validateSinceQuery(req.query.since);
      await matchesService.streamBallsSince(matchId, since, res);
    },

    async simulate(req: Request, res: Response): Promise<void> {
      const matchId = validateMatchIdParam(req.params.id);
      const { action } = validateSimulateBody(req.body);
      const result =
        action === 'restart'
          ? await matchesService.restartMatchCycle(matchId)
          : await matchesService.simulateStep(matchId);
      res.status(200).json(result);
    },
  };
}
