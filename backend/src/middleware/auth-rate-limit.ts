import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { EMAIL_MAX_LENGTH, isPlainObject, normalizeEmail } from '../utils/validators.js';

export interface AuthRateLimitOptions {
  windowMs: number;
  maxIpRequests: number;
  maxLoginAccountRequests: number;
  maxConcurrentAuthOps: number;
  maxKeys?: number;
  now?: () => number;
}

export interface AuthRateLimiter {
  signup: RequestHandler;
  login: RequestHandler;
  /** Removes expired timestamp entries to keep memory strictly bounded. */
  sweep(): void;
  /** Releases any background cleanup timer (useful in graceful shutdown & tests). */
  close(): void;
  /** Diagnostic entry counts for unit tests. */
  stats(): { ipKeys: number; accountKeys: number; activeOps: number };
}

class RollingWindowStore {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
    private readonly maxKeys: number,
    private readonly now: () => number,
  ) {}

  consume(key: string): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const currentTime = this.now();
    const cutoff = currentTime - this.windowMs;
    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    // Bound memory usage against floods of unique emails or IPs: sweep expired entries
    // first, and if still at capacity evict the oldest inserted key in O(1).
    if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
      this.sweep();
      if (this.buckets.size >= this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
    }

    if (active.length >= this.maxRequests) {
      const oldest = active[0] ?? currentTime;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - currentTime) / 1000));
      this.buckets.set(key, active);
      return { allowed: false, retryAfterSec };
    }

    active.push(currentTime);
    // Refresh insertion position on active keys for FIFO-like eviction ordering.
    this.buckets.delete(key);
    this.buckets.set(key, active);
    return { allowed: true };
  }

  sweep(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [key, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, active);
      }
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}

/**
 * Lightweight single-instance rolling-window rate limiter + bcrypt concurrency guard.
 * Note: Distributed rate limiting moves to Redis in Phase 12 (G1 multi-instance scaling).
 * Relies on `req.ip`, so Express `trust proxy` stays false unless behind a trusted reverse proxy.
 */
export function createAuthRateLimiter(options: AuthRateLimitOptions): AuthRateLimiter {
  const now = options.now ?? (() => Date.now());
  const maxKeys = options.maxKeys ?? 10_000;
  const ipStore = new RollingWindowStore(options.windowMs, options.maxIpRequests, maxKeys, now);
  const accountStore = new RollingWindowStore(
    options.windowMs,
    options.maxLoginAccountRequests,
    maxKeys,
    now,
  );
  let activeOps = 0;

  const sweep = () => {
    ipStore.sweep();
    accountStore.sweep();
  };

  // Unref timer so it never prevents Node/Vitest from exiting cleanly.
  const cleanupTimer = setInterval(sweep, Math.max(1_000, options.windowMs));
  cleanupTimer.unref();

  function sendRateLimited(res: Response, retryAfterSec: number, message: string): void {
    res.setHeader('Retry-After', String(retryAfterSec));
    res.status(429).json({ error: message, code: 'RATE_LIMITED' });
  }

  function acquireConcurrencySlot(res: Response): boolean {
    if (activeOps >= options.maxConcurrentAuthOps) {
      sendRateLimited(res, 1, 'Authentication service busy; please retry shortly');
      return false;
    }
    activeOps += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeOps = Math.max(0, activeOps - 1);
    };
    res.once('finish', release);
    res.once('close', release);
    return true;
  }

  function makeMiddleware(checkAccount: boolean): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
      const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
      const ipResult = ipStore.consume(ipKey);
      if (!ipResult.allowed) {
        sendRateLimited(
          res,
          ipResult.retryAfterSec,
          'Too many authentication requests; please try again later',
        );
        return;
      }

      if (checkAccount && isPlainObject(req.body) && typeof req.body.email === 'string') {
        const normalized = normalizeEmail(req.body.email);
        if (normalized.length > 0 && normalized.length <= EMAIL_MAX_LENGTH) {
          const accountResult = accountStore.consume(normalized);
          if (!accountResult.allowed) {
            sendRateLimited(
              res,
              accountResult.retryAfterSec,
              'Too many login attempts for this account; please try again later',
            );
            return;
          }
        }
      }

      if (!acquireConcurrencySlot(res)) return;
      next();
    };
  }

  return {
    signup: makeMiddleware(false),
    login: makeMiddleware(true),
    sweep,
    close() {
      clearInterval(cleanupTimer);
    },
    stats() {
      return { ipKeys: ipStore.size, accountKeys: accountStore.size, activeOps };
    },
  };
}
