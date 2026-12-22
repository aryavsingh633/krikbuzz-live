import { randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import { AppError } from '../../utils/errors.js';
import { BCRYPT_MAX_PASSWORD_BYTES } from '../../utils/validators.js';

/**
 * Bcrypt hashes are truncated silently at 72 UTF-8 bytes by the underlying Blowfish algorithm.
 * Rejecting inputs above 72 bytes prevents two distinct long passphrases from sharing a hash.
 */
function assertBcryptByteLimit(password: string): void {
  if (Buffer.byteLength(password, 'utf8') > BCRYPT_MAX_PASSWORD_BYTES) {
    throw new AppError(
      400,
      `Password must not exceed ${BCRYPT_MAX_PASSWORD_BYTES} UTF-8 bytes`,
      'VALIDATION_ERROR',
    );
  }
}

/**
 * Asynchronously hashes a plaintext password with bcrypt.
 * Default cost factor 12 balances brute-force resistance (~250-400ms/hash) against CPU usage;
 * tune on target EC2 hardware via BCRYPT_ROUNDS.
 */
export async function hashPassword(password: string, rounds: number): Promise<string> {
  assertBcryptByteLimit(password);
  return bcrypt.hash(password, rounds);
}

/**
 * Safely compares a plaintext password against a stored bcrypt hash.
 * Returns false on invalid/corrupted hashes rather than crashing login requests.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (Buffer.byteLength(password, 'utf8') > BCRYPT_MAX_PASSWORD_BYTES) {
    return false;
  }
  if (!storedHash || !storedHash.startsWith('$2')) {
    return false;
  }
  try {
    return await bcrypt.compare(password, storedHash);
  } catch {
    return false;
  }
}

const dummyHashByRounds = new Map<number, Promise<string>>();

/**
 * Generates a per-cost-factor dummy bcrypt hash once at runtime (never hardcoded).
 * Login compares nonexistent emails against this hash so response timing stays comparable
 * to real accounts, reducing timing-based account enumeration.
 */
export function getDummyPasswordHash(rounds: number): Promise<string> {
  let pending = dummyHashByRounds.get(rounds);
  if (!pending) {
    pending = bcrypt.hash(randomBytes(24).toString('base64url'), rounds);
    dummyHashByRounds.set(rounds, pending);
  }
  return pending;
}
