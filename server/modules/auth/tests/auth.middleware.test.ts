import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import express from 'express';

// The signing secret is read when the module loads.
const JWT_SECRET = 'test-signing-secret';
process.env.JWT_SECRET = JWT_SECRET;

const { closeConnection, initializeDatabase, userDb } = await import('@/modules/database/index.js');
const { authenticateToken, authenticateWebSocket, readBearerToken } = await import('../auth.middleware.js');
const { generateToken, onAuthTokenRevoked, revokeAuthToken } = await import('../auth-token.service.js');
const { requireAllowedOrigin } = await import('../request-origin.service.js');
const { createAuthRouter } = await import('../auth.routes.js');

const previousDatabasePath = process.env.DATABASE_PATH;
let directory = '';
let user: { id: number; username: string };

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'auth-middleware-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  user = { id: Number(userDb.createUser('owner', 'hash').id), username: 'owner' };
});

after(async () => {
  closeConnection();
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  await rm(directory, { recursive: true, force: true });
});

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A token as issued before this version (no id), or with another algorithm or age. */
function signToken(claims: Record<string, unknown> = {}, algorithm: 'HS256' | 'HS512' = 'HS256'): string {
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: algorithm, typ: 'JWT' })}.${encode({
    userId: user.id, username: user.username, iat: now, exp: now + 3_600, ...claims,
  })}`;
  const digest = algorithm === 'HS256' ? 'sha256' : 'sha512';
  return `${body}.${createHmac(digest, JWT_SECRET).update(body).digest('base64url')}`;
}

async function withServer(run: (url: string) => Promise<void>): Promise<void> {
  const app = express();
  const respond: express.RequestHandler = (_req, res) => { res.json({ ok: true }); };
  app.use('/api', requireAllowedOrigin);
  app.use('/api/auth', express.json(), createAuthRouter({
    logout: (token: string | null) => {
      if (token) revokeAuthToken(token);
      return { success: true };
    },
  } as never, { authenticateToken, isSetupAllowed: () => true }));
  app.use('/api/projects', authenticateToken, respond);
  app.use('/api/providers', authenticateToken, respond);
  app.use('/api/git', authenticateToken, respond);
  app.use(((error, _req, res, _next) => {
    res.status(error.statusCode ?? 500).json({ error: { code: error.code } });
  }) as express.ErrorRequestHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

test('tokens issued by an earlier version work; other algorithms and secrets do not', async () => {
  await withServer(async (url) => {
    assert.equal((await fetch(`${url}/api/git/x`, bearer(signToken()))).status, 200);
    assert.equal((await fetch(`${url}/api/git/x`, bearer(generateToken(user)))).status, 200);
    assert.equal((await fetch(`${url}/api/git/x`, bearer(signToken({}, 'HS512')))).status, 401);
    const expired = await fetch(`${url}/api/git/x`, bearer(signToken({ iat: 1, exp: 2 })));
    assert.equal(expired.status, 401);
    assert.equal(expired.headers.get('X-Auth-Error'), 'session-expired');
  });
});

test('tokens of two sign-ins in the same second differ', () => {
  assert.notEqual(generateToken(user), generateToken(user));
});

test('the URL carries a token only on the two event streams, and only for GET', async () => {
  await withServer(async (url) => {
    const query = `token=${encodeURIComponent(generateToken(user))}`;
    const status = async (pathname: string, method = 'GET') =>
      (await fetch(`${url}${pathname}?${query}`, { method })).status;

    assert.equal(await status('/api/projects/clone-progress'), 200);
    assert.equal(await status('/api/providers/search/sessions'), 200);
    assert.equal(await status('/api/projects/clone-progress', 'POST'), 401);
    assert.equal(await status('/api/projects'), 401);
    assert.equal(await status('/api/projects/clone-progress/more'), 401);
    assert.equal(await status('/api/git/x'), 401);
  });
});

test('logging out ends that token for HTTP and WebSocket and leaves others alone', async () => {
  await withServer(async (url) => {
    const now = Math.floor(Date.now() / 1000);
    // Past half its life, so every authenticated response offers a new token.
    const token = signToken({ iat: now - 3_000, exp: now + 600 });
    const other = generateToken(user);
    const revokedHashes: string[] = [];
    const unsubscribe = onAuthTokenRevoked((hash) => revokedHashes.push(hash));

    const socketUser = authenticateWebSocket(token);
    assert.equal(socketUser?.userId, user.id);
    assert.equal(socketUser?.tokenExpiresAt, now + 600);
    assert.ok((await fetch(`${url}/api/git/x`, bearer(token))).headers.get('X-Refreshed-Token'));

    const logout = await fetch(`${url}/api/auth/logout`, { method: 'POST', ...bearer(token) });
    assert.equal(logout.status, 200);
    assert.equal(logout.headers.get('X-Refreshed-Token'), null, 'logging out must not hand out a new token');
    unsubscribe();

    assert.deepEqual(revokedHashes, [socketUser?.tokenHash]);
    const refused = await fetch(`${url}/api/git/x`, bearer(token));
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get('X-Auth-Error'), 'invalid-token');
    assert.equal(authenticateWebSocket(token), null);
    assert.equal((await fetch(`${url}/api/git/x`, bearer(other))).status, 200);
    assert.ok(authenticateWebSocket(other));
  });
});

test('a failing database is a server error, not a rejected token', async () => {
  await withServer(async (url) => {
    const token = generateToken(user);
    const getUserById = userDb.getUserById;
    userDb.getUserById = () => { throw new Error('database is locked'); };
    try {
      const response = await fetch(`${url}/api/git/x`, bearer(token));
      assert.equal(response.status, 500);
      assert.equal(response.headers.get('X-Auth-Error'), null);
      assert.equal(authenticateWebSocket(token), null);
    } finally {
      userDb.getUserById = getUserById;
    }
  });
});

test('API calls from another site are refused before the route sees them', async () => {
  await withServer(async (url) => {
    const { headers } = bearer(generateToken(user));
    const foreign = await fetch(`${url}/api/git/x`, { headers: { ...headers, Origin: 'https://foreign.example' } });
    assert.equal(foreign.status, 403);
    assert.deepEqual(await foreign.json(), { error: { code: 'ORIGIN_NOT_ALLOWED' } });
    assert.equal((await fetch(`${url}/api/git/x`, { headers: { ...headers, Origin: url } })).status, 200);
  });
});

test('readBearerToken reads the header only', () => {
  assert.equal(readBearerToken({ headers: { authorization: 'Bearer abc' } } as never), 'abc');
  assert.equal(readBearerToken({ headers: {} } as never), null);
});
