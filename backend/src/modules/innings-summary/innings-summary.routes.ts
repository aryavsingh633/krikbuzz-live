import { Router, type NextFunction, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import { validateMatchIdParam } from '../matches/matches.validation.js';
import { getInningsSummariesForMatch } from './innings-summary.repository.js';

export interface CreateInningsSummaryRouterOptions {
  prisma: PrismaClient;
  readRateLimit?: (req: Request, res: Response, next: NextFunction) => void;
}

function parseOptionalCycleNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^[1-9]\d{0,8}$/.test(raw.trim())) {
    throw new AppError(400, 'Query parameter "cycle" must be a positive integer', 'INVALID_CYCLE');
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new AppError(400, 'Query parameter "cycle" must be a positive integer', 'INVALID_CYCLE');
  }
  return n;
}

/**
 * Read-only summary retrieval endpoint:
 * GET /api/matches/:id/innings-summaries[?cycle=<cycleNumber>]
 */
export function createInningsSummaryRouter(options: CreateInningsSummaryRouterOptions): Router {
  const router = Router();
  const handlers: Array<(req: Request, res: Response, next: NextFunction) => void> = [];
  if (options.readRateLimit) handlers.push(options.readRateLimit);

  router.get(
    '/:id/innings-summaries',
    ...handlers,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const matchId = validateMatchIdParam(req.params.id);
        const cycleNumber = parseOptionalCycleNumber(req.query.cycle);
        const result = await getInningsSummariesForMatch(options.prisma, matchId, cycleNumber);
        if (result.status !== 'OK') {
          if (result.status === 'MATCH_NOT_FOUND') {
            throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
          }
          throw new AppError(
            404,
            cycleNumber !== undefined
              ? `Match cycle #${cycleNumber} not found for match "${matchId}"`
              : `No active cycle found for match "${matchId}"`,
            'CYCLE_NOT_FOUND',
          );
        }
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(result.data);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
