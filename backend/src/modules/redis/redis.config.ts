export interface RedisConfig {
  readonly enabled: boolean;
  readonly url: string;
  readonly keyPrefix: string;
  readonly connectTimeoutMs: number;
  readonly reconnectMaxDelayMs: number;
  readonly rateLimitFailOpen: boolean;
}

/**
 * Redacts userinfo/password from Redis URLs before logging so credentials are never exposed.
 */
export function redactRedisUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) parsed.password = '***';
    if (parsed.username) parsed.username = '***';
    return parsed.toString();
  } catch {
    return '[invalid-redis-url]';
  }
}

/** Validates Redis namespace prefix to prevent wildcards or control characters in channel names. */
export function normalizeRedisPrefix(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9:_-]/g, '');
  return cleaned || 'krikbuzz:dev';
}

export function buildEventsChannel(keyPrefix: string): string {
  return `${normalizeRedisPrefix(keyPrefix)}:events`;
}
