import type { Request, Response } from 'express';
import { AppError } from '../../utils/errors.js';
import type { PredictionsService } from './predictions.service.js';
import {
  validateHistoryLimitQuery,
  validatePredictionMatchId,
  validateSubmitPredictionBody,
} from './predictions.validation.js';

export function createPredictionsController(predictionsService: PredictionsService) {
  return {
    async submit(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
      }
      const matchId = validatePredictionMatchId(req.params.id);
      const input = validateSubmitPredictionBody(req.body);
      const prediction = await predictionsService.submitPrediction(matchId, req.user.id, input);
      res.status(201).json({ prediction });
    },

    async getMine(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
      }
      const matchId = validatePredictionMatchId(req.params.id);
      const limit = validateHistoryLimitQuery(req.query.limit);
      const payload = await predictionsService.getMyPredictions(matchId, req.user.id, limit);
      res.status(200).json(payload);
    },
  };
}
