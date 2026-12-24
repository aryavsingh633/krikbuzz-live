import { createHash, randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AuthRateLimitOptions, AuthRateLimiter } from '../../middleware/auth-rate-limit.js';
import { EMAIL_MAX_LENGTH, isPlainObject, normalizeEmail } from '../../utils/validators.js';
import type { ChatRateLimiter } from '../chat/chat.rate-limit.js';
import type { RedisManager } from './redis.client.js';
import { normalizeRedisPrefix } from './redis.config.js';

/**
 * Hashes normalized account identifiers (e.g. email) before storing Redis rate-limit keys
 * so raw PII never appears in Redis keyspace dumps, memory monitors, or error logs.
 */
export function hashRateLimitIdentity(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/**
 * Atomic Redis rolling-window rate limiter implemented in Lua.
 *
 * Returns `{ allowed (1 | 0), retryAfterSec }`.
 * Executing ZREMRANGEBYSCORE + ZCARD + conditional ZADD + PEXPIRE inside a single Lua
 * script guarantees exact cross-instance enforcement without TOCTOU races between backends.
 */
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxRequests = tonumber(ARGV[3])
local member = ARGV[4]

local cutoff = nowMs - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)

if count >= maxRequests then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestTs = nowMs
  if oldest[2] then
    oldestTs = tonumber(oldest[2])
  end
  local retryMs = (oldestTs + windowMs) - nowMs
  if retryMs < 1000 then retryMs = 1000 end
  local retrySec = math.ceil(retryMs / 1000)
  redis.call('PEXPIRE', key, windowMs + 1000)
  return {0, retrySec}
end

redis.call('ZADD', key, nowMs, member)
redis.call('PEXPIRE', key, windowMs + 1000)
return {1, 0}
`;

export async function consumeRedisWindow(
  redis: RedisManager,
  redisKey: string,
  windowMs: number,
  maxRequests: number,
  nowMs = Date.now(),
): Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }> {
  const member = `${nowMs}:${randomUUID().slice(0, 8)}`;
  const raw = await redis.evalScript(
    SLIDING_WINDOW_LUA,
    [redisKey],
    [String(nowMs), String(windowMs), String(maxRequests), member],
  );
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new Error('Unexpected Redis Lua rate-limiter response');
  }
  const allowed = Number(raw[0]) === 1;
  if (allowed) return { allowed: true };
  const retryAfterSec = Math.max(1, Number(raw[1]) || 1);
  return { allowed: false, retryAfterSec };
}

export interface RedisRateLimitOptions {
  redis: RedisManager;
  namespace: string;
  maxRequests: number;
  windowMs: number;
  keyStrategy: 'user' | 'ip';
  code: string;
  message: string;
  /** Default false: fail closed (HTTP 503) when Redis is down so limits are never silently bypassed. */
  failOpen?: boolean;
}

/**
 * Distributed Express rolling-window rate limiter matching the `ChatRateLimiter` interface.
 */
export function createRedisRateLimiter(options: RedisRateLimitOptions): ChatRateLimiter {
  const prefix = normalizeRedisPrefix(options.redis.config.keyPrefix);
  const failOpen = options.failOpen ?? options.redis.config.rateLimitFailOpen;

  const middleware: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
    const identity =
      options.keyStrategy === 'user'
        ? req.user?.id
        : req.ip || req.socket.remoteAddress || 'unknown';
    if (!identity) {
      res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
      return;
    }

    const key = `${prefix}:rl:${options.namespace}:${identity}`;
    try {
      const result = await consumeRedisWindow(
        options.redis,
        key,
        options.windowMs,
        options.maxRequests,
      );
      if (!result.allowed) {
        res.setHeader('Retry-After', String(result.retryAfterSec));
        res.status(429).json({ error: options.message, code: options.code });
        return;
      }
      next();
    } catch (err) {
      console.warn(
        `[redis-rl:${options.namespace}] unavailable:`,
        err instanceof Error ? err.message : 'Unknown error',
      );
      if (failOpen) {
        next();
        return;
      }
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        error: 'Rate-limiting service temporarily unavailable. Please retry shortly.',
        code: 'RATE_LIMITER_UNAVAILABLE',
      });
    }
  };

  return {
    middleware,
    sweep() {
      // Redis automatically expires sorted sets via PEXPIRE.
    },
    close() {
      // Connection lifecycle is owned by RedisManager.
    },
    stats() {
      return { keys: 0 };
    },
  };
}

/**
 * Distributed auth rate limiter enforcing shared IP + account limits across all backend
 * instances while keeping local bcrypt concurrency capping per process.
 */
export function createDistributedAuthRateLimiter(
  redis: RedisManager,
  options: AuthRateLimitOptions & { failOpen?: boolean },
): AuthRateLimiter {
  const prefix = normalizeRedisPrefix(redis.config.keyPrefix);
  const failOpen = options.failOpen ?? redis.config.rateLimitFailOpen;
  let activeOps = 0;

  function acquireConcurrencySlot(res: Response): boolean {
    if (activeOps >= options.maxConcurrentAuthOps) {
      res.setHeader('Retry-After', '1');
      res.status(429).json({
        error: 'Authentication service busy; please retry shortly',
        code: 'RATE_LIMITED',
      });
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
    return async (req: Request, res: Response, next: NextFunction) => {
      const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
      try {
        const ipRes = await consumeRedisWindow(
          redis,
          `${prefix}:rl:auth-ip:${ipKey}`,
          options.windowMs,
          options.maxIpRequests,
        );
        if (!ipRes.allowed) {
          res.setHeader('Retry-After', String(ipRes.retryAfterSec));
          res.status(429).json({
            error: 'Too many authentication requests; please try again later',
            code: 'RATE_LIMITED',
          });
          return;
        }

        if (checkAccount && isPlainObject(req.body) && typeof req.body.email === 'string') {
          const normalized = normalizeEmail(req.body.email);
          if (normalized.length > 0 && normalized.length <= EMAIL_MAX_LENGTH) {
            const hashedEmail = hashRateLimitIdentity(normalized);
            const accRes = await consumeRedisWindow(
              redis,
              `${prefix}:rl:auth-acct:${hashedEmail}`,
              options.windowMs,
              options.maxLoginAccountRequests,
            );
            if (!accRes.allowed) {
              res.setHeader('Retry-After', String(accRes.retryAfterSec));
              res.status(429).json({
                error: 'Too many login attempts for this account; please try again later',
                code: 'RATE_LIMITED',
              });
              return;
            }
          }
        }
      } catch (err) {
        console.warn(
          '[redis-rl:auth] unavailable:',
          err instanceof Error ? err.message : 'Unknown error',
        );
        if (!failOpen) {
          res.setHeader('Retry-After', '5');
          res.status(503).json({
            error: 'Authentication rate limiter temporarily unavailable. Please retry shortly.',
            code: 'RATE_LIMITER_UNAVAILABLE',
          });
          return;
        }
      }

      if (!acquireConcurrencySlot(res)) return;
      next();
    };
  }

  return {
    signup: makeMiddleware(false),
    login: makeMiddleware(true),
    sweep() {
      // Auto-expired in Redis via PEXPIRE.
    },
    close() {
      // Connection lifecycle is owned by RedisManager.
    },
    stats() {
      return { ipKeys: 0, accountKeys: 0, activeOps };
    },
  };
}
