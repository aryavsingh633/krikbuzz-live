import { createClient, type RedisClientType } from 'redis';
import { redactRedisUrl, type RedisConfig } from './redis.config.js';

export interface RedisHealthStatus {
  enabled: boolean;
  healthy: boolean;
  publisherReady: boolean;
  subscriberReady: boolean;
  lastError: string | null;
}

export interface RedisManager {
  readonly config: RedisConfig;
  connect(): Promise<void>;
  isHealthy(): boolean;
  getStatus(): RedisHealthStatus;
  ping(): Promise<boolean>;
  publish(channel: string, payload: string): Promise<number>;
  subscribe(channel: string, listener: (message: string) => void): Promise<void>;
  unsubscribe(channel: string): Promise<void>;
  evalScript(script: string, keys: string[], args: string[]): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Manages dedicated publisher & subscriber connections using the official `redis` client.
 *
 * Why two connections?
 * Once a Redis socket enters Pub/Sub subscribe mode, the Redis protocol forbids normal commands
 * (PUBLISH, EVAL, PING). Keeping separate publisher and subscriber clients allows real-time
 * event fan-out alongside atomic Lua rate limiting on the same Redis server.
 */
export function createRedisManager(config: RedisConfig): RedisManager {
  const safeUrl = redactRedisUrl(config.url);
  let lastError: string | null = null;
  let closing = false;
  let connectedOnce = false;

  const reconnectStrategy = (retries: number): number => {
    const base = Math.min(config.reconnectMaxDelayMs, 100 * 2 ** Math.min(retries, 6));
    const jitter = Math.floor(Math.random() * 100);
    return Math.min(config.reconnectMaxDelayMs, base + jitter);
  };

  const makeClient = (role: 'pub' | 'sub'): RedisClientType => {
    const client = createClient({
      url: config.url,
      // Disable unbounded offline command queues on publisher so commands fail fast with HTTP 503
      // during outages instead of accumulating indefinitely in Node.js heap memory.
      // (Subscriber auto-resubscribes internally via node-redis upon reconnect.)
      disableOfflineQueue: role === 'pub',
      socket: {
        connectTimeout: config.connectTimeoutMs,
        reconnectStrategy: (retries) => {
          if (closing) return false as unknown as number;
          return reconnectStrategy(retries);
        },
      },
    }) as RedisClientType;

    client.on('error', (err) => {
      const msg = err instanceof Error ? err.message : 'Redis error';
      lastError = `${role}: ${msg}`;
      if (!closing) {
        console.warn(`[redis:${role}] url=${safeUrl} error=${msg}`);
      }
    });
    client.on('ready', () => {
      if (lastError?.startsWith(`${role}:`)) {
        lastError = null;
      }
    });
    return client;
  };

  const publisher = makeClient('pub');
  const subscriber = makeClient('sub');
  const subscribedChannels = new Set<string>();
  const COMMAND_TIMEOUT_MS = Math.max(1_000, Math.min(config.connectTimeoutMs, 5_000));

  async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Redis ${label} timed out after ${COMMAND_TIMEOUT_MS}ms`)),
            COMMAND_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const getStatus = (): RedisHealthStatus => ({
    enabled: config.enabled,
    healthy: !closing && publisher.isReady && subscriber.isReady,
    publisherReady: publisher.isReady,
    subscriberReady: subscriber.isReady,
    lastError,
  });

  return {
    config,

    async connect(): Promise<void> {
      if (connectedOnce) return;
      connectedOnce = true;
      await Promise.all([publisher.connect(), subscriber.connect()]);
      console.log(`[redis] Connected publisher & subscriber (${safeUrl}, prefix=${config.keyPrefix})`);
    },

    isHealthy(): boolean {
      return getStatus().healthy;
    },

    getStatus,

    async ping(): Promise<boolean> {
      if (closing || !publisher.isReady) return false;
      try {
        const res = await publisher.ping();
        return res === 'PONG';
      } catch {
        return false;
      }
    },

    async publish(channel: string, payload: string): Promise<number> {
      if (closing || !publisher.isReady) {
        throw new Error('Redis publisher is not ready');
      }
      return withTimeout(publisher.publish(channel, payload), 'publish');
    },

    async subscribe(channel: string, listener: (message: string) => void): Promise<void> {
      // Guard against duplicate listener registration on the same channel within one manager.
      if (subscribedChannels.has(channel)) return;
      subscribedChannels.add(channel);
      try {
        await subscriber.subscribe(channel, (message) => {
          listener(message);
        });
      } catch (err) {
        subscribedChannels.delete(channel);
        throw err;
      }
    },

    async unsubscribe(channel: string): Promise<void> {
      subscribedChannels.delete(channel);
      if (!subscriber.isOpen) return;
      await subscriber.unsubscribe(channel);
    },

    async evalScript(script: string, keys: string[], args: string[]): Promise<unknown> {
      if (closing || !publisher.isReady) {
        throw new Error('Redis publisher is not ready');
      }
      return withTimeout(publisher.eval(script, { keys, arguments: args }), 'eval');
    },

    async close(): Promise<void> {
      if (closing) return;
      closing = true;
      const closeOne = async (c: RedisClientType) => {
        if (!c.isOpen) return;
        const timer = setTimeout(() => {
          void c.destroy();
        }, 2_000);
        timer.unref();
        try {
          await c.quit();
        } catch {
          c.destroy();
        } finally {
          clearTimeout(timer);
        }
      };
      await Promise.allSettled([closeOne(subscriber), closeOne(publisher)]);
    },
  };
}
