import { describe, expect, it } from 'vitest';
import { parseEnv } from '../config/env.js';

const VALID_SECRET = 'test-secret-with-more-than-thirty-two-bytes-123456';

describe('parseEnv', () => {
  it('accepts valid environment configuration', () => {
    const env = parseEnv({
      NODE_ENV: 'development',
      PORT: '4000',
      DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5434/krikbuzz_dev?schema=public',
      JWT_SECRET: VALID_SECRET,
    });

    expect(env.nodeEnv).toBe('development');
    expect(env.port).toBe(4000);
    expect(env.bcryptRounds).toBe(12);
    expect(env.trustProxy).toBe(false);
    expect(env.jwtIssuer).toBe('krikbuzz-live');
    expect(env.jwtAudience).toBe('krikbuzz-live-api');
  });

  it('rejects missing DATABASE_URL', () => {
    expect(() =>
      parseEnv({ NODE_ENV: 'test', PORT: '4000', JWT_SECRET: VALID_SECRET }),
    ).toThrow(/DATABASE_URL is required/);
  });

  it('rejects non-postgresql DATABASE_URL protocol', () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: 'mysql://user:pass@localhost:3306/db',
        JWT_SECRET: VALID_SECRET,
      }),
    ).toThrow(/postgresql:\/\/ or postgres:\/\//);
  });

  it('rejects missing or short JWT_SECRET', () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
      }),
    ).toThrow(/JWT_SECRET is required/);

    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: 'too-short-secret',
      }),
    ).toThrow(/at least 32 bytes/);
  });

  it('rejects placeholder JWT_SECRET values', () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: 'replace_with_at_least_32_bytes_of_random_secret',
      }),
    ).toThrow(/placeholder/);
  });

  it('rejects out-of-range PORT and invalid NODE_ENV', () => {
    expect(() =>
      parseEnv({
        PORT: '99999',
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
      }),
    ).toThrow(/PORT must be an integer/);

    expect(() =>
      parseEnv({
        NODE_ENV: 'staging',
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
      }),
    ).toThrow(/NODE_ENV must be one of/);
  });

  it('enforces safe BCRYPT_ROUNDS bounds in production and globally', () => {
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        BCRYPT_ROUNDS: '4',
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
      }),
    ).toThrow(/BCRYPT_ROUNDS must be an integer between 10 and 15/);

    expect(() =>
      parseEnv({
        NODE_ENV: 'development',
        BCRYPT_ROUNDS: '20',
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
      }),
    ).toThrow(/BCRYPT_ROUNDS must be an integer between 4 and 15/);
  });

  it('validates simulator interval and lease timing relationships', () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
        SIMULATOR_INTERVAL_MS: '3500',
      }),
    ).toThrow(/SIMULATOR_INTERVAL_MS/);

    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
        SIMULATOR_LEASE_DURATION_MS: '5000',
        SIMULATOR_LEASE_RENEW_INTERVAL_MS: '3000',
      }),
    ).toThrow(/strictly less than half/);
  });

  it('rejects incompatible AI interactive concurrency reserve >= global maxConcurrent', () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
        AI_GLOBAL_MAX_CONCURRENT: '1',
        AI_INTERACTIVE_RESERVED_CONCURRENT: '1',
      }),
    ).toThrow(/AI_INTERACTIVE_RESERVED_CONCURRENT/);

    // Explicit shared single-slot degraded mode (reserved = 0) IS allowed.
    const shared = parseEnv({
      DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
      JWT_SECRET: VALID_SECRET,
      AI_GLOBAL_MAX_CONCURRENT: '1',
      AI_INTERACTIVE_RESERVED_CONCURRENT: '0',
    });
    expect(shared.aiGlobalMaxConcurrent).toBe(1);
    expect(shared.aiInteractiveReservedConcurrent).toBe(0);
  });

  it('validates explicit PostgreSQL pool configuration defaults and bounds (F-08)', () => {
    const defaults = parseEnv({
      DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
      JWT_SECRET: VALID_SECRET,
    });
    expect(defaults.pgPoolMax).toBe(10);
    expect(defaults.pgPoolIdleTimeoutMs).toBe(30_000);
    expect(defaults.pgPoolConnectionTimeoutMs).toBe(5_000);

    const custom = parseEnv({
      DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
      JWT_SECRET: VALID_SECRET,
      PG_POOL_MAX: '20',
      PG_POOL_IDLE_TIMEOUT_MS: '60000',
      PG_POOL_CONNECTION_TIMEOUT_MS: '8000',
    });
    expect(custom.pgPoolMax).toBe(20);
    expect(custom.pgPoolIdleTimeoutMs).toBe(60_000);
    expect(custom.pgPoolConnectionTimeoutMs).toBe(8_000);

    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
        PG_POOL_MAX: '200',
      }),
    ).toThrow(/PG_POOL_MAX/);
    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
        PG_POOL_IDLE_TIMEOUT_MS: '500',
      }),
    ).toThrow(/PG_POOL_IDLE_TIMEOUT_MS/);
    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
        PG_POOL_CONNECTION_TIMEOUT_MS: '100',
      }),
    ).toThrow(/PG_POOL_CONNECTION_TIMEOUT_MS/);
  });

  it('defaults WS_RECONCILE_INTERVAL_MS to 400ms and enforces 200..30000ms bounds', () => {
    const defaults = parseEnv({
      DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
      JWT_SECRET: VALID_SECRET,
    });
    expect(defaults.wsReconcileIntervalMs).toBe(400);

    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
        JWT_SECRET: VALID_SECRET,
        WS_RECONCILE_INTERVAL_MS: '100',
      }),
    ).toThrow(/WS_RECONCILE_INTERVAL_MS/);
  });
});
