import { ScoringError } from './scoring.errors.js';
import type { PredictionBucket } from './scoring.types.js';

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new ScoringError(
      'INVALID_STATE',
      `${label} must be a non-negative integer (received ${String(value)})`,
    );
  }
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new ScoringError(
      'INVALID_STATE',
      `${label} must be a positive integer (received ${String(value)})`,
    );
  }
}

/**
 * Returns completed full overs from an integer legal-ball count.
 * Cricket overs MUST NEVER be computed using ordinary floating-point decimal arithmetic
 * because "1.5" + 0.1 = "1.6" instead of "2.0".
 */
export function getCompletedOvers(legalBalls: number, legalBallsPerOver = 6): number {
  assertNonNegativeInt(legalBalls, 'legalBalls');
  assertPositiveInt(legalBallsPerOver, 'legalBallsPerOver');
  return Math.floor(legalBalls / legalBallsPerOver);
}

/** Returns legal deliveries bowled inside the current incomplete over (0..legalBallsPerOver-1). */
export function getBallsInCurrentOver(legalBalls: number, legalBallsPerOver = 6): number {
  assertNonNegativeInt(legalBalls, 'legalBalls');
  assertPositiveInt(legalBallsPerOver, 'legalBallsPerOver');
  return legalBalls % legalBallsPerOver;
}

/**
 * Formats integer legal balls into standard cricket display notation (e.g., 89 -> "14.5").
 * Display helper only — never use the returned string in arithmetic.
 */
export function formatOvers(legalBalls: number, legalBallsPerOver = 6): string {
  const completed = getCompletedOvers(legalBalls, legalBallsPerOver);
  const balls = getBallsInCurrentOver(legalBalls, legalBallsPerOver);
  return `${completed}.${balls}`;
}

/**
 * Returns the 1-indexed over number for predictions and over_results.
 * 0..5 legal balls -> Over 1; 6..11 -> Over 2; 120 -> capped at maxOvers (20) when complete.
 */
export function getCurrentOverNumber(
  legalBalls: number,
  maxOvers = 20,
  legalBallsPerOver = 6,
): number {
  assertNonNegativeInt(legalBalls, 'legalBalls');
  assertPositiveInt(maxOvers, 'maxOvers');
  assertPositiveInt(legalBallsPerOver, 'legalBallsPerOver');
  const maxLegalBalls = maxOvers * legalBallsPerOver;
  if (legalBalls >= maxLegalBalls) {
    return maxOvers;
  }
  return Math.floor(legalBalls / legalBallsPerOver) + 1;
}

export function isOverComplete(legalBallsInOver: number, legalBallsPerOver = 6): boolean {
  assertNonNegativeInt(legalBallsInOver, 'legalBallsInOver');
  assertPositiveInt(legalBallsPerOver, 'legalBallsPerOver');
  return legalBallsInOver === legalBallsPerOver;
}

export function getRemainingLegalBalls(
  legalBalls: number,
  maxOvers = 20,
  legalBallsPerOver = 6,
): number {
  assertNonNegativeInt(legalBalls, 'legalBalls');
  assertPositiveInt(maxOvers, 'maxOvers');
  assertPositiveInt(legalBallsPerOver, 'legalBallsPerOver');
  return Math.max(0, maxOvers * legalBallsPerOver - legalBalls);
}

/** Maps total team runs scored in a completed over (including extras) to official prediction buckets. */
export function getPredictionBucket(overRuns: number): PredictionBucket {
  assertNonNegativeInt(overRuns, 'overRuns');
  if (overRuns <= 5) return '0-5';
  if (overRuns <= 10) return '6-10';
  return '11+';
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Safely converts a PostgreSQL BIGINT sequence value to a JSON-compatible JS integer.
 * Rejects negative values and values beyond Number.MAX_SAFE_INTEGER instead of silently losing precision.
 */
export function toSafeSeqNumber(seq: bigint): number {
  if (seq < 0n || seq > MAX_SAFE_BIGINT) {
    throw new ScoringError(
      'UNSAFE_INTEGER',
      `Sequence value ${seq.toString()} is outside the safe JSON integer range`,
    );
  }
  return Number(seq);
}
