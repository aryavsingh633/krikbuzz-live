import type { Request, Response } from 'express';
import { AppError } from '../../utils/errors.js';
import type { AuthService } from './auth.service.js';
import { validateLoginBody, validateSignupBody } from './auth.validation.js';

export function createAuthController(authService: AuthService) {
  return {
    async signup(req: Request, res: Response): Promise<void> {
      const input = validateSignupBody(req.body);
      const result = await authService.signup(input);
      res.status(201).json(result);
    },

    async login(req: Request, res: Response): Promise<void> {
      const input = validateLoginBody(req.body);
      const result = await authService.login(input);
      res.status(200).json(result);
    },

    me(req: Request, res: Response): void {
      if (!req.user) {
        throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
      }
      res.status(200).json({ user: req.user });
    },
  };
}
