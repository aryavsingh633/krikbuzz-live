import { AppError } from '../../utils/errors.js';
import { assertAllowedKeys, isPlainObject } from '../../utils/validators.js';
import type { PredictionBucket } from '../scoring/index.js';
import type { SubmitPredictionInput } from './predictions.types.js';

const SUBMIT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'innings',
  'over',
  'bucket',
  'expectedCycleNumber',
]);

const VALID_BUCKETS: ReadonlySet<string> = new Set(['0-5', '6-10', '11+']);

export function validatePredictionMatchId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'Invalid match ID', 'VALIDATION_ERROR');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    throw new AppError(400, 'Match ID must be between 1 and 64 characters', 'VALIDATION_ERROR');
  }
  return trimmed;
}

export function validateSubmitPredictionBody(body: unknown): SubmitPredictionInput {
  if (!isPlainObject(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  // Reject unknown/privileged keys (userId, status, pointsAwarded, actualBucket, etc.)
  assertAllowedKeys(body, SUBMIT_ALLOWED_KEYS);

  const rawInnings = body.innings;
  if (typeof rawInnings !== 'number' || !Number.isInteger(rawInnings) || (rawInnings !== 1 && rawInnings !== 2)) {
    throw new AppError(400, 'Field "innings" must be integer 1 or 2', 'VALIDATION_ERROR');
  }

  const rawOver = body.over;
  if (
    typeof rawOver !== 'number' ||
    !Number.isSafeInteger(rawOver) ||
    rawOver < 1 ||
    rawOver > 20
  ) {
    throw new AppError(400, 'Field "over" must be an integer between 1 and 20', 'VALIDATION_ERROR');
  }

  const rawBucket = body.bucket;
  if (typeof rawBucket !== 'string' || !VALID_BUCKETS.has(rawBucket)) {
    throw new AppError(
      400,
      'Field "bucket" must be exactly "0-5", "6-10", or "11+"',
      'VALIDATION_ERROR',
    );
  }

  let expectedCycleNumber: number | undefined;
  if (body.expectedCycleNumber !== undefined) {
    const rawCycle = body.expectedCycleNumber;
    if (typeof rawCycle !== 'number' || !Number.isSafeInteger(rawCycle) || rawCycle < 1) {
      throw new AppError(
        400,
        'Field "expectedCycleNumber" must be a positive safe integer',
        'VALIDATION_ERROR',
      );
    }
    expectedCycleNumber = rawCycle;
  }

  return {
    innings: rawInnings as 1 | 2,
    over: rawOver,
    bucket: rawBucket as PredictionBucket,
    ...(expectedCycleNumber !== undefined ? { expectedCycleNumber } : {}),
  };
}

export function validateHistoryLimitQuery(raw: unknown): number {
  if (raw === undefined) return 20;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new AppError(400, 'Query parameter "limit" must be an integer between 1 and 50', 'VALIDATION_ERROR');
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > 50) {
    throw new AppError(400, 'Query parameter "limit" must be between 1 and 50', 'VALIDATION_ERROR');
  }
  return n;
}
