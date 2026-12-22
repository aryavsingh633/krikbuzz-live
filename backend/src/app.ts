import express, { type NextFunction, type Request, type Response } from 'express';

/**
 * Builds the Express app without calling app.listen() so automated tests
 * can mount isolated HTTP servers on ephemeral ports.
 */
export function createApp() {
  const app = express();

  // Bound JSON payloads to reduce accidental memory abuse.
  app.use(express.json({ limit: '64kb' }));

  // Official evaluator health contract — must return exactly {"status":"ok"}.
  app.get('/api/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' });
  });

  // Explicit 404 for unknown routes.
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
  });

  // Centralized safe error handler (handles malformed JSON without leaking internals).
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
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
