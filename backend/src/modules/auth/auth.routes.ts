import { Router, type RequestHandler } from 'express';
import { createAuthController } from './auth.controller.js';
import type { AuthService } from './auth.service.js';

export interface AuthRouterDeps {
  authService: AuthService;
  authenticate: RequestHandler;
  signupRateLimit: RequestHandler;
  loginRateLimit: RequestHandler;
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  const controller = createAuthController(deps.authService);

  router.post('/signup', deps.signupRateLimit, controller.signup);
  router.post('/login', deps.loginRateLimit, controller.login);
  router.get('/me', deps.authenticate, controller.me);

  return router;
}
