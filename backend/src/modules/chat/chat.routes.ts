import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { AppError } from '../../utils/errors.js';
import type { ChatService } from './chat.service.js';
import {
  validateChatHistoryQuery,
  validateChatMatchId,
  validateChatMessageBody,
} from './chat.validation.js';

export interface ChatRouterDeps {
  chatService: ChatService;
  authenticate: RequestHandler;
  /** Permits FAN and ADMIN accounts. */
  authorizeParticipant: RequestHandler;
  /** Official 5 messages / 10 seconds per-user limiter (MUST run before AI moderation). */
  postRateLimit: RequestHandler;
  /** Independent generous read limiter for public history & reconnect catch-up. */
  readRateLimit: RequestHandler;
}

/** Validates match ID + JSON body BEFORE consuming the user's 5/10s chat rate-limit bucket. */
function validatePostChatInput(req: Request, res: Response, next: NextFunction): void {
  const matchId = validateChatMatchId(req.params.id);
  const text = validateChatMessageBody(req.body);
  res.locals.chatMatchId = matchId;
  res.locals.chatText = text;
  next();
}

export function createChatRouter(deps: ChatRouterDeps): Router {
  const router = Router();

  router.post(
    '/:id/chat',
    deps.authenticate,
    deps.authorizeParticipant,
    validatePostChatInput,
    deps.postRateLimit,
    async (req: Request, res: Response) => {
      if (!req.user) {
        throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
      }
      const matchId = res.locals.chatMatchId as string;
      const text = res.locals.chatText as string;
      const message = await deps.chatService.postMessage(
        matchId,
        { id: req.user.id, name: req.user.name },
        text,
      );
      res.status(201).json({ message });
    },
  );

  router.get('/:id/chat', deps.readRateLimit, async (req: Request, res: Response) => {
    const matchId = validateChatMatchId(req.params.id);
    const query = validateChatHistoryQuery(req.query as Record<string, unknown>);
    const response = await deps.chatService.getMessages(matchId, query);
    res.status(200).json(response);
  });

  return router;
}
