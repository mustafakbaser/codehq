import type { NextFunction, Request, Response } from 'express';

import { userDb } from '@/modules/database/index.js';
import type { AuthenticatedWebSocketUser } from '@/shared/types.js';
import { IS_PLATFORM, secretsMatch } from '@/shared/utils.js';

import { generateToken, verifyAuthToken } from './auth-token.service.js';

type AuthenticatedRequest = Request & { user?: unknown };

/**
 * The only routes that take the token from the URL: the browser's EventSource
 * cannot set headers. URLs end up in history and proxy logs, so no other route
 * accepts it there.
 */
const QUERY_TOKEN_PATHS = new Set([
  '/api/projects/clone-progress',
  '/api/providers/search/sessions',
]);

/** Used by the server entrypoint for the optional API-wide key. */
export function validateApiKey(req: Request, res: Response, next: NextFunction): void {
  // Skip API key validation if not configured
  if (!process.env.API_KEY) {
    next();
    return;
  }

  if (!secretsMatch(req.headers['x-api-key'], process.env.API_KEY)) {
    res.status(401).json({ error: 'Invalid API key' });
    return;
  }
  next();
}

/** Used by the Auth routes to find the token a logout ends. */
export function readBearerToken(req: Request): string | null {
  return req.headers.authorization?.split(' ')[1] || null;
}

function readRequestToken(req: Request): string | null {
  const bearerToken = readBearerToken(req);
  if (bearerToken) {
    return bearerToken;
  }
  const queryToken = req.query.token;
  return req.method === 'GET'
    && typeof queryToken === 'string'
    && QUERY_TOKEN_PATHS.has(`${req.baseUrl}${req.path}`)
    ? queryToken
    : null;
}

function rejectToken(
  res: Response,
  reason: 'invalid-token' | 'session-expired',
  error: string,
): void {
  res.setHeader('X-Auth-Error', reason);
  res.status(401).json({
    error,
    code: reason === 'session-expired' ? 'AUTH_TOKEN_EXPIRED' : 'AUTH_TOKEN_INVALID',
  });
}

/** Used by the server entrypoint and the Auth routes to require a signed-in user. */
export function authenticateToken(req: Request, res: Response, next: NextFunction): void {
  // Platform mode:  use single database user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (!user) {
        res.status(500).json({ error: 'Platform mode: No user found in database' });
        return;
      }
      (req as AuthenticatedRequest).user = user;
    } catch (error) {
      console.error('Platform mode error:', error);
      res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
      return;
    }
    next();
    return;
  }

  // Normal OSS JWT validation
  const token = readRequestToken(req);
  if (!token) {
    rejectToken(res, 'invalid-token', 'Access denied. No token provided.');
    return;
  }

  let verification: ReturnType<typeof verifyAuthToken>;
  try {
    verification = verifyAuthToken(token);
  } catch (error) {
    // The token was not judged, so the client must not drop its session.
    next(error);
    return;
  }

  switch (verification.status) {
    case 'expired':
      rejectToken(res, 'session-expired', 'Session expired. Please log in again.');
      return;
    case 'revoked':
      rejectToken(res, 'invalid-token', 'This session was signed out. Please log in again.');
      return;
    case 'user-missing':
      rejectToken(res, 'invalid-token', 'Invalid token. User not found.');
      return;
    case 'invalid':
      console.warn('Token verification failed:', verification.reason);
      rejectToken(res, 'invalid-token', 'Invalid token');
      return;
  }

  // Auto-refresh: if token is past halfway through its lifetime, issue a new one
  const { user, issuedAt, expiresAt } = verification;
  if (expiresAt && issuedAt) {
    const now = Math.floor(Date.now() / 1000);
    const halfLife = (expiresAt - issuedAt) / 2;
    if (now > issuedAt + halfLife) {
      res.setHeader('X-Refreshed-Token', generateToken(user));
    }
  }

  (req as AuthenticatedRequest).user = user;
  next();
}

/**
 * Used by WebSocket setup to authenticate an upgrade. `tokenHash` and
 * `tokenExpiresAt` let the gateway close the socket when its token ends.
 */
export function authenticateWebSocket(token: string | null): AuthenticatedWebSocketUser | null {
  // Platform mode: bypass token validation, return first user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (user) {
        return { id: user.id, userId: user.id, username: user.username };
      }
      return null;
    } catch (error) {
      console.error('Platform mode WebSocket error:', error);
      return null;
    }
  }

  // Normal OSS JWT validation
  if (!token) {
    return null;
  }

  try {
    const verification = verifyAuthToken(token);
    if (verification.status !== 'valid') {
      if (verification.status === 'invalid') {
        console.warn('WebSocket token verification failed:', verification.reason);
      }
      return null;
    }
    return {
      userId: verification.user.id,
      username: verification.user.username,
      tokenHash: verification.tokenHash,
      tokenExpiresAt: verification.expiresAt,
    };
  } catch (error) {
    console.warn('WebSocket token verification failed:', error instanceof Error ? error.message : String(error));
    return null;
  }
}
