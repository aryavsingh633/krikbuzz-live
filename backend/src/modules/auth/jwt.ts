import jwt, { type SignOptions } from 'jsonwebtoken';
import { AppError } from '../../utils/errors.js';
import { isPlainObject, isUuid } from '../../utils/validators.js';
import type { VerifiedToken } from './auth.types.js';

export interface JwtConfig {
  secret: string;
  expiresIn: string;
  issuer: string;
  audience: string;
}

/**
 * Signs a minimal HS256 JWT identifying only the user ID (`sub`).
 * Roles are intentionally omitted from claims — authentication middleware reads the
 * authoritative role from PostgreSQL so revoked admin privileges take effect immediately.
 */
export function signAuthToken(userId: string, config: JwtConfig): string {
  const options: SignOptions = {
    algorithm: 'HS256',
    subject: userId,
    issuer: config.issuer,
    audience: config.audience,
    expiresIn: config.expiresIn as SignOptions['expiresIn'],
  };
  return jwt.sign({}, config.secret, options);
}

/**
 * Verifies HS256 signature, issuer, audience, expiration, and required runtime claims.
 * Explicit `algorithms: ['HS256']` blocks algorithm-confusion and `alg: none` attacks.
 */
export function verifyAuthToken(token: string, config: JwtConfig): VerifiedToken {
  if (!token || typeof token !== 'string') {
    throw new AppError(401, 'Authentication token is required', 'UNAUTHORIZED');
  }

  let decoded: unknown;
  try {
    decoded = jwt.verify(token, config.secret, {
      algorithms: ['HS256'],
      issuer: config.issuer,
      audience: config.audience,
      complete: false,
    });
  } catch {
    throw new AppError(401, 'Invalid or expired authentication token', 'UNAUTHORIZED');
  }

  if (!isPlainObject(decoded)) {
    throw new AppError(401, 'Invalid token payload', 'UNAUTHORIZED');
  }

  const { sub, iat, exp } = decoded;
  if (typeof sub !== 'string' || !isUuid(sub)) {
    throw new AppError(401, 'Invalid token subject claim', 'UNAUTHORIZED');
  }
  if (typeof iat !== 'number' || !Number.isFinite(iat)) {
    throw new AppError(401, 'Invalid token issued-at claim', 'UNAUTHORIZED');
  }
  if (typeof exp !== 'number' || !Number.isFinite(exp)) {
    throw new AppError(401, 'Invalid token expiration claim', 'UNAUTHORIZED');
  }

  return { sub, iat, exp };
}
