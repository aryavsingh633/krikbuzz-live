import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { AppError } from '../../utils/errors.js';
import type { AskService } from './ask.service.js';
import { validateAskBody, validateAskMatchId } from './ask.validation.js';

export interface AskRouterDeps {
  askService: AskService;
  rateLimit: RequestHandler;
  maxConcurrentGlobal: number;
  maxConcurrentPerIp: number;
}

/**
 * Concurrency guard preventing slow LLM intent calls from exhausting server resources.
 * Releases permits deterministically on both `finish` and `close` (aborted clients).
 */
export function createAskConcurrencyGuard(
  maxGlobal: number,
  maxPerIp: number,
): RequestHandler {
  let activeGlobal = 0;
  const activeByIp = new Map<string, number>();

  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const currentIp = activeByIp.get(ip) ?? 0;

    if (activeGlobal >= maxGlobal || currentIp >= maxPerIp) {
      res.setHeader('Retry-After', '2');
      res.status(429).json({
        error: 'Too many concurrent questions. Please wait a moment and try again.',
        code: 'ASK_CONCURRENCY_LIMITED',
      });
      return;
    }

    activeGlobal += 1;
    activeByIp.set(ip, currentIp + 1);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeGlobal = Math.max(0, activeGlobal - 1);
      const nextIp = (activeByIp.get(ip) ?? 1) - 1;
      if (nextIp <= 0) activeByIp.delete(ip);
      else activeByIp.set(ip, nextIp);
    };

    res.once('finish', release);
    res.once('close', release);
    next();
  };
}

export function createAskRouter(deps: AskRouterDeps): Router {
  const router = Router();
  const concurrencyGuard = createAskConcurrencyGuard(
    deps.maxConcurrentGlobal,
    deps.maxConcurrentPerIp,
  );

  router.post(
    '/:id/ask',
    deps.rateLimit,
    concurrencyGuard,
    async (req: Request, res: Response) => {
      const matchId = validateAskMatchId(req.params.id);
      const question = validateAskBody(req.body);
      const result = await deps.askService.answerQuestion(matchId, question);
      if (!result.answer) {
        throw new AppError(500, 'Failed to generate answer', 'INTERNAL_ERROR');
      }
      res.status(200).json(result);
    },
  );

  return router;
}
