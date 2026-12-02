import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import { appConfigDb, revokedTokensDb, userDb } from '@/modules/database/index.js';

type TokenClaims = { userId?: unknown; iat?: unknown; exp?: unknown };

type JsonWebTokenAdapter = {
  sign(payload: object, secret: string, options: { algorithm: 'HS256'; expiresIn: string; jwtid: string }): string;
  verify(token: string, secret: string, options: { algorithms: ['HS256'] }): TokenClaims | string;
  TokenExpiredError: new (...args: never[]) => Error;
};

type TokenUser = NonNullable<ReturnType<typeof userDb.getUserById>>;

type VerifiedToken = {
  status: 'valid';
  user: TokenUser;
  tokenHash: string;
  /** Unix seconds, or null for a token without that claim. */
  issuedAt: number | null;
  expiresAt: number | null;
};

type TokenVerification =
  | VerifiedToken
  | { status: 'expired' }
  | { status: 'revoked' }
  | { status: 'user-missing' }
  | { status: 'invalid'; reason: string };

// jsonwebtoken does not ship TypeScript declarations in this project, so its
// CommonJS runtime surface is narrowed here.
const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken') as JsonWebTokenAdapter;

// Use env var if set, otherwise auto-generate a unique secret per installation
const JWT_SECRET = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();

const revocationListeners = new Set<(tokenHash: string) => void>();

function readSeconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function verifySignature(token: string): TokenClaims {
  const claims = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  if (typeof claims === 'string') {
    throw new Error('unexpected token payload');
  }
  return claims;
}

/** Used by the Auth service, routes and middleware to issue a 7-day sign-in token. */
export function generateToken(user: { id: number | bigint; username: string }): string {
  return jwt.sign(
    { userId: user.id, username: user.username },
    JWT_SECRET,
    // Without an id, two sign-ins within one second get the same token, and
    // logging one of them out would end the other.
    { algorithm: 'HS256', expiresIn: '7d', jwtid: randomUUID() },
  );
}

/**
 * Used by the Auth middleware for HTTP requests and WebSocket upgrades. Only
 * database errors throw; every rejected token is described by the result.
 */
export function verifyAuthToken(token: string): TokenVerification {
  let claims: TokenClaims;
  try {
    claims = verifySignature(token);
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      return { status: 'expired' };
    }
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error) };
  }

  const tokenHash = hashToken(token);
  if (revokedTokensDb.isRevoked(tokenHash)) {
    return { status: 'revoked' };
  }

  // Verify user still exists and is active
  const user = typeof claims.userId === 'number' ? userDb.getUserById(claims.userId) : undefined;
  if (!user) {
    return { status: 'user-missing' };
  }

  return {
    status: 'valid',
    user,
    tokenHash,
    issuedAt: readSeconds(claims.iat),
    expiresAt: readSeconds(claims.exp),
  };
}

/** Used by the Auth service on logout. A token that does not verify needs no record. */
export function revokeAuthToken(token: string): void {
  let claims: TokenClaims;
  try {
    claims = verifySignature(token);
  } catch {
    return;
  }

  const tokenHash = hashToken(token);
  revokedTokensDb.revoke(tokenHash, readSeconds(claims.exp) ?? Number.MAX_SAFE_INTEGER);
  for (const listener of revocationListeners) {
    listener(tokenHash);
  }
}

/** Used by WebSocket setup to close the sockets a logged-out token opened. */
export function onAuthTokenRevoked(listener: (tokenHash: string) => void): () => void {
  revocationListeners.add(listener);
  return () => revocationListeners.delete(listener);
}
