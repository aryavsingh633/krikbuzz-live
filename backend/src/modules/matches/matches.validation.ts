import { AppError } from '../../utils/errors.js';
import { assertAllowedKeys, isPlainObject } from '../../utils/validators.js';

const SIMULATE_ALLOWED_KEYS: ReadonlySet<string> = new Set(['action']);

/**
 * Validates the match ID path parameter strictly against empty/whitespace/oversized values.
 */
export function validateMatchIdParam(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'Invalid match ID', 'VALIDATION_ERROR');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    throw new AppError(400, 'Match ID must be between 1 and 64 characters', 'VALIDATION_ERROR');
  }
  return trimmed;
}

/**
 * Validates the optional `since` query parameter as a non-negative safe integer bigint.
 * Defaults to 0n when omitted so callers receive all deliveries from sequence 1 upward.
 */
export function validateSinceQuery(raw: unknown): bigint {
  if (raw === undefined) return 0n;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new AppError(400, 'Query parameter "since" must be a non-negative integer', 'VALIDATION_ERROR');
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new AppError(400, 'Query parameter "since" must be a non-negative integer', 'VALIDATION_ERROR');
  }
  const parsed = BigInt(trimmed);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AppError(400, 'Query parameter "since" exceeds safe integer range', 'VALIDATION_ERROR');
  }
  return parsed;
}

/**
 * Validates the optional `cycle` query parameter as a positive integer cycle number.
 */
export function validateCycleQuery(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new AppError(400, 'Query parameter "cycle" must be a positive integer', 'VALIDATION_ERROR');
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new AppError(400, 'Query parameter "cycle" must be a positive integer', 'VALIDATION_ERROR');
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
    throw new AppError(400, 'Query parameter "cycle" must be between 1 and 1000000', 'VALIDATION_ERROR');
  }
  return parsed;
}

/**
 * Validates the optional POST /api/matches/:id/simulate body.
 * - Empty body or `{ "action": "step" }` triggers one authoritative transactional delivery.
 * - `{ "action": "restart" }` explicitly starts a new cycle for a completed match.
 */
export function validateSimulateBody(body: unknown): { action: 'step' | 'restart' } {
  if (body === undefined || body === null) {
    return { action: 'step' };
  }
  if (!isPlainObject(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  assertAllowedKeys(body, SIMULATE_ALLOWED_KEYS);
  const action = body.action ?? 'step';
  if (action !== 'step' && action !== 'restart') {
    throw new AppError(
      400,
      'Unsupported simulate action (expected "step" or "restart")',
      'VALIDATION_ERROR',
    );
  }
  return { action };
}
