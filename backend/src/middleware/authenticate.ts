import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient } from '../generated/prisma/client.js';
import { verifyAuthToken, type JwtConfig } from '../modules/auth/jwt.js';
import { AppError } from '../utils/errors.js';

/**
 * Extracts a strict `Authorization: Bearer <token>` header value.
 * Rejects extra whitespace segments, alternate schemes, or empty tokens.
 */
function extractBearerToken(header: string | undefined): string {
  if (!header) {
    throw new AppError(401, 'Missing Authorization header', 'UNAUTHORIZED');
  }
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    throw new AppError(401, 'Malformed Authorization header', 'UNAUTHORIZED');
  }
  return parts[1];
}

/**
 * Verifies the Bearer JWT and loads the current user record from PostgreSQL.
 * Fetching the user ensures deleted accounts and revoked admin privileges take effect immediately.
 */
export function createAuthenticate(prisma: PrismaClient, jwtConfig: JwtConfig) {
  return async function authenticate(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> {
    const token = extractBearerToken(req.headers.authorization);
    const payload = verifyAuthToken(token, jwtConfig);

    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
      },
    });

    if (!user) {
      throw new AppError(401, 'Authenticated user no longer exists', 'UNAUTHORIZED');
    }

    req.user = user;
    next();
  };
}
