import { describe, expect, it } from 'vitest';
import { parseEnv } from '../config/env.js';

describe('parseEnv', () => {
  it('accepts valid environment configuration', () => {
    const env = parseEnv({
      NODE_ENV: 'development',
      PORT: '4000',
      DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5434/krikbuzz_dev?schema=public',
    });

    expect(env).toStrictEqual({
      nodeEnv: 'development',
      port: 4000,
      databaseUrl: 'postgresql://user:pass@127.0.0.1:5434/krikbuzz_dev?schema=public',
    });
  });

  it('applies safe defaults for NODE_ENV and PORT when omitted', () => {
    const env = parseEnv({
      DATABASE_URL: 'postgres://user:pass@localhost:5434/krikbuzz_dev',
    });

    expect(env.nodeEnv).toBe('development');
    expect(env.port).toBe(4000);
  });

  it('rejects missing DATABASE_URL', () => {
    expect(() => parseEnv({ NODE_ENV: 'test', PORT: '4000' })).toThrow(
      /DATABASE_URL is required/,
    );
  });

  it('rejects non-postgresql DATABASE_URL protocol', () => {
    expect(() =>
      parseEnv({ DATABASE_URL: 'mysql://user:pass@localhost:3306/db' }),
    ).toThrow(/postgresql:\/\/ or postgres:\/\//);
  });

  it('rejects out-of-range PORT', () => {
    expect(() =>
      parseEnv({
        PORT: '99999',
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
      }),
    ).toThrow(/PORT must be an integer/);
  });

  it('rejects invalid NODE_ENV', () => {
    expect(() =>
      parseEnv({
        NODE_ENV: 'staging',
        DATABASE_URL: 'postgresql://user:pass@localhost:5434/db',
      }),
    ).toThrow(/NODE_ENV must be one of/);
  });
});
