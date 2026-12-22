import type { NextFunction, Request, Response } from 'express';
import type { Role } from '../generated/prisma/client.js';
import { AppError } from '../utils/errors.js';

/**
 * Server-side RBAC guard. Always mount after `authenticate`.
 * Returns 401 if unauthenticated and 403 when the user lacks a required role.
 */
export function authorize(...allowedRoles: Role[]) {
  const allowed = new Set<Role>(allowedRoles);
  return function authorizeRole(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): void {
    if (!req.user) {
      throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
    }
    if (!allowed.has(req.user.role)) {
      throw new AppError(403, 'Insufficient permissions', 'FORBIDDEN');
    }
    next();
  };
}
