import type { NextFunction, Request, RequestHandler, Response } from 'express';

/** Official competition limit: max 5 chat submission attempts per 10 seconds per user. */
export const CHAT_RATE_LIMIT_MAX_MESSAGES = 5;
export const CHAT_RATE_LIMIT_WINDOW_MS = 10_000;

export interface ChatRateLimitOptions {
  maxRequests?: number;
  windowMs?: number;
  maxKeys?: number;
  now?: () => number;
  keyStrategy?: 'user' | 'ip';
  code?: string;
  message?: string;
}

export interface ChatRateLimiter {
  middleware: RequestHandler;
  /** Removes expired timestamp buckets so memory stays strictly bounded. */
  sweep(): void;
  /** Stops the background cleanup timer for graceful shutdown and clean test teardown. */
  close(): void;
  /** Diagnostic counts for tests. */
  stats(): { keys: number };
}

/**
 * Single-instance rolling-window rate limiter for fan chat endpoints.
 *
 * Concurrency guarantee:
 * Check-and-reserve happens synchronously inside the Express middleware BEFORE any async
 * database check or OpenRouter moderation call begins. In Node's single-threaded event loop,
 * concurrent POSTs from the same user cannot race past the 5-messages-per-10s limit, and
 * rejected (422) or failed (503) moderation attempts remain counted to prevent AI cost abuse.
 *
 * Note: Distributed multi-instance enforcement moves to Redis in Phase 12 (G1).
 */
export function createChatRateLimiter(options: ChatRateLimitOptions = {}): ChatRateLimiter {
  const maxRequests = options.maxRequests ?? CHAT_RATE_LIMIT_MAX_MESSAGES;
  const windowMs = options.windowMs ?? CHAT_RATE_LIMIT_WINDOW_MS;
  const maxKeys = options.maxKeys ?? 10_000;
  const now = options.now ?? (() => Date.now());
  const keyStrategy = options.keyStrategy ?? 'user';
  const code = options.code ?? 'CHAT_RATE_LIMITED';
  const message =
    options.message ??
    `Rate limit exceeded: max ${maxRequests} messages per ${Math.round(windowMs / 1000)} seconds.`;

  const buckets = new Map<string, number[]>();

  const sweep = () => {
    const cutoff = now() - windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, active);
      }
    }
  };

  // Unref timer so it never prevents Node/Vitest from exiting cleanly.
  const cleanupTimer = setInterval(sweep, Math.max(1_000, windowMs));
  cleanupTimer.unref();

  const middleware: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    const key =
      keyStrategy === 'user'
        ? req.user?.id
        : req.ip || req.socket.remoteAddress || 'unknown';

    if (!key) {
      res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
      return;
    }

    const currentTime = now();
    const cutoff = currentTime - windowMs;
    const prev = buckets.get(key) ?? [];
    const active = prev.filter((ts) => ts > cutoff);

    if (!buckets.has(key) && buckets.size >= maxKeys) {
      sweep();
      if (buckets.size >= maxKeys) {
        // Never evict an actively rate-limited key (prevents key-flood limit bypass).
        // Prefer evicting an under-limit key; if all entries are actively limited, fail closed.
        let evictKey: string | null = null;
        for (const [candidate, timestamps] of buckets.entries()) {
          if (timestamps.length < maxRequests) {
            evictKey = candidate;
            break;
          }
        }
        if (evictKey !== null) {
          buckets.delete(evictKey);
        } else {
          res.setHeader('Retry-After', '1');
          res.status(429).json({ error: message, code });
          return;
        }
      }
    }

    if (active.length >= maxRequests) {
      const oldest = active[0] ?? currentTime;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - currentTime) / 1000));
      buckets.set(key, active);
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({ error: message, code });
      return;
    }

    // Reserve slot synchronously BEFORE async match lookup / OpenRouter moderation call.
    active.push(currentTime);
    buckets.delete(key);
    buckets.set(key, active);
    next();
  };

  return {
    middleware,
    sweep,
    close() {
      clearInterval(cleanupTimer);
    },
    stats() {
      return { keys: buckets.size };
    },
  };
}
