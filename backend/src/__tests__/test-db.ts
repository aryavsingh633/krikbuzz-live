import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const ALLOWED_LOCAL_TEST_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
]);
const EXPECTED_LOCAL_TEST_PORT = '5434';
const EXPECTED_LOCAL_TEST_DB = 'krikbuzz_test';

/**
 * Validates a TEST_DATABASE_URL strictly before any integration test connects or cleans up rows.
 * Extracted as a pure helper so unit tests can verify every unsafe configuration is rejected.
 */
export function validateTestDatabaseUrl(
  rawTestUrl: string | undefined,
  rawDevUrl: string | undefined,
): string {
  const testUrl = (rawTestUrl ?? '').trim();
  if (!testUrl) {
    throw new Error(
      'TEST_DATABASE_URL is required for database integration tests (refusing to fall back to DATABASE_URL).',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(testUrl);
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid URL.');
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('TEST_DATABASE_URL must use postgresql:// or postgres:// protocol.');
  }

  if (!ALLOWED_LOCAL_TEST_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing to run integration tests against non-local host "${parsed.hostname}". Only loopback hosts are allowed.`,
    );
  }

  if (parsed.port !== EXPECTED_LOCAL_TEST_PORT) {
    throw new Error(
      `Refusing to run integration tests against unexpected port "${parsed.port || '(default)'}". Expected dedicated local port ${EXPECTED_LOCAL_TEST_PORT}.`,
    );
  }

  const dbName = parsed.pathname.replace(/^\//, '');
  if (dbName !== EXPECTED_LOCAL_TEST_DB) {
    throw new Error(
      `Refusing to run integration tests against unexpected database "${dbName}". Expected "${EXPECTED_LOCAL_TEST_DB}".`,
    );
  }

  const devUrl = (rawDevUrl ?? '').trim();
  if (devUrl && devUrl === testUrl) {
    throw new Error('TEST_DATABASE_URL must be different from DATABASE_URL.');
  }

  return testUrl;
}

/**
 * Loads backend/.env (only if TEST_DATABASE_URL is unset) and validates it strictly.
 */
export function getTestDatabaseUrl(): string {
  const envPath = resolve(import.meta.dirname, '../../.env');
  if (
    !process.env.TEST_DATABASE_URL &&
    existsSync(envPath) &&
    typeof process.loadEnvFile === 'function'
  ) {
    process.loadEnvFile(envPath);
  }

  return validateTestDatabaseUrl(process.env.TEST_DATABASE_URL, process.env.DATABASE_URL);
}
