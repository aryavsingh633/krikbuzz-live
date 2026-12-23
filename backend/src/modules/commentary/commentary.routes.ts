import { Router, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import { fetchCommentarySinceSeq } from './ai-job.repository.js';
import type { CommentaryRuntimeStatus } from './ai-job.worker.js';

const MATCH_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export interface CommentaryRouterOptions {
  prisma: PrismaClient;
  getStatus?: () => Promise<CommentaryRuntimeStatus>;
}

/**
 * Public read endpoint supporting bounded commentary catch-up after WebSocket reconnect
 * and reporting accurate runtime commentary status (disabled / pending / active / unavailable).
 */
export function createCommentaryRouter(
  prismaOrOptions: PrismaClient | CommentaryRouterOptions,
): Router {
  const prisma = 'match' in prismaOrOptions ? prismaOrOptions : prismaOrOptions.prisma;
  const getStatus = 'match' in prismaOrOptions ? undefined : prismaOrOptions.getStatus;
  const router = Router();

  router.get('/:id/commentary', async (req: Request, res: Response) => {
    const rawId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!MATCH_ID_REGEX.test(rawId)) {
      throw new AppError(400, 'Invalid match ID', 'VALIDATION_ERROR');
    }

    const rawAfter = req.query.afterSeq;
    let afterSeq = 0n;
    if (rawAfter !== undefined) {
      if (typeof rawAfter !== 'string' || !/^\d+$/.test(rawAfter.trim())) {
        throw new AppError(400, 'Query "afterSeq" must be a non-negative integer', 'VALIDATION_ERROR');
      }
      afterSeq = BigInt(rawAfter.trim());
    }

    const rawLimit = req.query.limit;
    let limit = 60;
    if (rawLimit !== undefined) {
      if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit.trim())) {
        throw new AppError(400, 'Query "limit" must be an integer between 1 and 200', 'VALIDATION_ERROR');
      }
      const parsed = Number(rawLimit.trim());
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new AppError(400, 'Query "limit" must be an integer between 1 and 200', 'VALIDATION_ERROR');
      }
      limit = parsed;
    }

    const exists = await prisma.match.findUnique({ where: { id: rawId }, select: { id: true } });
    if (!exists) {
      throw new AppError(404, `Match "${rawId}" was not found`, 'MATCH_NOT_FOUND');
    }

    const [rows, status] = await Promise.all([
      fetchCommentarySinceSeq(prisma, rawId, afterSeq, limit),
      getStatus ? getStatus() : Promise.resolve(null),
    ]);

    res.status(200).json({
      matchId: rawId,
      status,
      commentaries: rows.map((r) => ({
        ballSeq: r.ballSeq,
        text: r.text,
        model: r.model,
        createdAt: r.createdAt,
      })),
    });
  });

  return router;
}
