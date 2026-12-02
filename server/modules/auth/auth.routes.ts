import express from 'express';
import type { RequestHandler } from 'express';

import { AppError } from '@/shared/utils.js';

import { readBearerToken } from './auth.middleware.js';
import type { createAuthService } from './auth.service.js';
import { readLoginAddress } from './login-throttle.service.js';

type AuthenticatedRequest = express.Request & { user?: unknown };

type AuthRouterDependencies = {
  authenticateToken: RequestHandler;
  isSetupAllowed(headers: express.Request['headers']): boolean;
};

function readCredentials(req: express.Request): { username?: unknown; password?: unknown } {
  return (req.body ?? {}) as { username?: unknown; password?: unknown };
}

/**
 * Creates the Auth transport adapter. Handlers only parse request data and
 * delegate authentication behavior to the injected application service.
 */
export function createAuthRouter(
  service: ReturnType<typeof createAuthService>,
  { authenticateToken, isSetupAllowed }: AuthRouterDependencies,
): express.Router {
  const router = express.Router();

  router.get('/status', (_req, res, next) => {
    try {
      res.json(service.getStatus());
    } catch (error) {
      next(error);
    }
  });

  router.post('/register', async (req, res, next) => {
    try {
      const { username, password } = readCredentials(req);
      res.json(await service.register(username, password, {
        setupAllowed: isSetupAllowed(req.headers),
        host: req.headers.host,
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post('/login', async (req, res, next) => {
    try {
      const { username, password } = readCredentials(req);
      const forwardedFor = req.headers['x-forwarded-for'];
      const address = readLoginAddress(
        req.socket.remoteAddress,
        Array.isArray(forwardedFor) ? forwardedFor.at(-1) : forwardedFor,
      );
      res.json(await service.login(username, password, address));
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 429) {
        const { retryAfterSeconds } = error.details as { retryAfterSeconds: number };
        res.setHeader('Retry-After', String(retryAfterSeconds));
      }
      next(error);
    }
  });

  router.get('/user', authenticateToken, (req, res) => {
    res.json(service.getCurrentUser((req as AuthenticatedRequest).user));
  });

  router.post('/refresh', authenticateToken, (req, res) => {
    res.json(service.refreshSession((req as AuthenticatedRequest).user));
  });

  router.post('/logout', authenticateToken, (req, res, next) => {
    try {
      // authenticateToken may have renewed the token this request ends.
      res.removeHeader('X-Refreshed-Token');
      res.json(service.logout(readBearerToken(req)));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
