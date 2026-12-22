import { AppError } from '../../utils/errors.js';
import {
  assertAllowedKeys,
  isPlainObject,
  validateEmail,
  validateName,
  validatePassword,
} from '../../utils/validators.js';
import type { LoginInput, SignupInput } from './auth.types.js';

const SIGNUP_ALLOWED_KEYS: ReadonlySet<string> = new Set(['email', 'password', 'name']);
const LOGIN_ALLOWED_KEYS: ReadonlySet<string> = new Set(['email', 'password']);

/**
 * Validates public signup payloads.
 * Strictly rejects unexpected fields (e.g., role, isAdmin, passwordHash) to block privilege escalation.
 */
export function validateSignupBody(body: unknown): SignupInput {
  if (!isPlainObject(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  assertAllowedKeys(body, SIGNUP_ALLOWED_KEYS);

  return {
    email: validateEmail(body.email),
    password: validatePassword(body.password, { enforceMinLength: true }),
    name: validateName(body.name),
  };
}

export function validateLoginBody(body: unknown): LoginInput {
  if (!isPlainObject(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  assertAllowedKeys(body, LOGIN_ALLOWED_KEYS);

  return {
    email: validateEmail(body.email),
    // Skip min-length check on login so accounts created under older policies can still authenticate.
    password: validatePassword(body.password, { enforceMinLength: false }),
  };
}
