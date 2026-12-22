import { AppError } from './errors.js';

export const EMAIL_MAX_LENGTH = 255;
export const NAME_MAX_LENGTH = 100;
export const PASSWORD_MIN_LENGTH = 8;
/** bcrypt silently truncates input past 72 UTF-8 bytes; we reject it explicitly instead. */
export const BCRYPT_MAX_PASSWORD_BYTES = 72;

// Practical RFC-style check avoiding catastrophic backtracking while rejecting obvious bad emails.
const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/; // eslint-disable-line no-control-regex

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rejects unexpected keys (e.g., role, isAdmin, passwordHash) to block mass-assignment attempts.
 */
export function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new AppError(400, `Unexpected field "${key}" in request body`, 'UNEXPECTED_FIELD');
    }
  }
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateEmail(value: unknown): string {
  if (typeof value !== 'string') {
    throw new AppError(400, 'Email must be a string', 'VALIDATION_ERROR');
  }
  const normalized = normalizeEmail(value);
  if (!normalized || normalized.length > EMAIL_MAX_LENGTH) {
    throw new AppError(
      400,
      `Email must be between 1 and ${EMAIL_MAX_LENGTH} characters`,
      'VALIDATION_ERROR',
    );
  }
  if (CONTROL_CHAR_REGEX.test(normalized) || !SIMPLE_EMAIL_REGEX.test(normalized)) {
    throw new AppError(400, 'Email must be a valid email address', 'VALIDATION_ERROR');
  }
  return normalized;
}

export function validateName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new AppError(400, 'Name must be a string', 'VALIDATION_ERROR');
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > NAME_MAX_LENGTH) {
    throw new AppError(
      400,
      `Name must be between 1 and ${NAME_MAX_LENGTH} characters`,
      'VALIDATION_ERROR',
    );
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    throw new AppError(400, 'Name contains invalid control characters', 'VALIDATION_ERROR');
  }
  return trimmed;
}

/**
 * Validates passwords WITHOUT trimming or normalizing so user intent is preserved.
 * Explicitly enforces bcrypt's 72-byte UTF-8 input ceiling (multi-byte Unicode counts by bytes).
 */
export function validatePassword(value: unknown, options?: { enforceMinLength?: boolean }): string {
  if (typeof value !== 'string') {
    throw new AppError(400, 'Password must be a string', 'VALIDATION_ERROR');
  }
  const enforceMin = options?.enforceMinLength ?? true;
  if (enforceMin && value.length < PASSWORD_MIN_LENGTH) {
    throw new AppError(
      400,
      `Password must be at least ${PASSWORD_MIN_LENGTH} characters`,
      'VALIDATION_ERROR',
    );
  }
  if (!enforceMin && value.length === 0) {
    throw new AppError(400, 'Password is required', 'VALIDATION_ERROR');
  }
  if (Buffer.byteLength(value, 'utf8') > BCRYPT_MAX_PASSWORD_BYTES) {
    throw new AppError(
      400,
      `Password must not exceed ${BCRYPT_MAX_PASSWORD_BYTES} UTF-8 bytes`,
      'VALIDATION_ERROR',
    );
  }
  return value;
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
