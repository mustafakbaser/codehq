import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { appConfigDb, closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { AppError } from '@/shared/index.js';

test('unread sessions are served per authenticated user and cleared by reading them', async () => {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'session-reads-routes-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  appConfigDb.set('session_reads_baseline', '2000-01-01T00:00:00.000Z');
  const userId = String(userDb.createUser('reader', 'unused-test-hash').id);
  const otherUserId = String(userDb.createUser('other-reader', 'unused-test-hash').id);
  sessionsDb.createAppSession('target', 'claude', '/workspace/reads', 'Target');

  const app = express().use(express.json());
  app.use((req, _res, next) => {
    (req as Request & { user: { id: number } }).user = { id: Number(req.get('x-test-user')) };
    next();
  });
  app.use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const appError = error instanceof AppError ? error : new AppError(String(error));
    res.status(appError.statusCode).json({ error: { code: appError.code } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers/sessions`;
  const unreadOf = async (user: string) => {
    const response = await fetch(`${baseUrl}/unread`, { headers: { 'x-test-user': user } });
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: { sessionIds: string[] } }).data.sessionIds;
  };
  const read = (sessionId: string, user: string) => fetch(`${baseUrl}/${sessionId}/read`, {
    method: 'PUT', headers: { 'x-test-user': user },
  });

  try {
    assert.equal((await fetch(`${baseUrl}/unread`)).status, 401);
    assert.equal((await read('target', '')).status, 401);
    assert.equal((await read('missing', userId)).status, 404);
    assert.equal((await read('bad%2Fid', userId)).status, 400);

    assert.deepEqual(await unreadOf(userId), ['target']);
    assert.equal((await read('target', userId)).status, 204);
    assert.deepEqual(await unreadOf(userId), []);
    assert.deepEqual(await unreadOf(otherUserId), ['target']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
