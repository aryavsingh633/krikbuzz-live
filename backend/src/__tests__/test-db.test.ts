import { describe, expect, it } from 'vitest';
import { validateTestDatabaseUrl } from './test-db.js';

describe('validateTestDatabaseUrl safety checks', () => {
  const valid = 'postgresql://krikbuzz:pass@127.0.0.1:5434/krikbuzz_test?schema=public';
  const dev = 'postgresql://krikbuzz:pass@127.0.0.1:5434/krikbuzz_dev?schema=public';

  it('accepts dedicated local krikbuzz_test URL on port 5434', () => {
    expect(validateTestDatabaseUrl(valid, dev)).toBe(valid);
  });

  it('rejects missing TEST_DATABASE_URL without falling back to DATABASE_URL', () => {
    expect(() => validateTestDatabaseUrl(undefined, dev)).toThrow(/TEST_DATABASE_URL is required/);
    expect(() => validateTestDatabaseUrl('', dev)).toThrow(/TEST_DATABASE_URL is required/);
  });

  it('rejects remote hosts, wrong ports, and unexpected database names', () => {
    expect(() =>
      validateTestDatabaseUrl('postgresql://u:p@prod.example.com:5434/krikbuzz_test', dev),
    ).toThrow(/non-local host/);

    expect(() =>
      validateTestDatabaseUrl('postgresql://u:p@127.0.0.1:5433/krikbuzz_test', dev),
    ).toThrow(/unexpected port/);

    expect(() =>
      validateTestDatabaseUrl('postgresql://u:p@127.0.0.1:5434/krikbuzz_dev', dev),
    ).toThrow(/unexpected database/);

    expect(() =>
      validateTestDatabaseUrl('postgresql://u:p@127.0.0.1:5434/other_test', dev),
    ).toThrow(/unexpected database/);
  });

  it('rejects matching DATABASE_URL', () => {
    expect(() => validateTestDatabaseUrl(valid, valid)).toThrow(/must be different/);
  });
});
