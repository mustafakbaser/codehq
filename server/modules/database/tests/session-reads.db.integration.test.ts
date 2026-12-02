import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { runMigrations } from '@/modules/database/migrations.js';
import { appConfigDb } from '@/modules/database/repositories/app-config.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionReadsDb } from '@/modules/database/repositories/session-reads.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
import { userDb } from '@/modules/database/repositories/users.js';

const setActivity = (sessionId: string, updatedAt: string) => {
  getConnection().prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?').run(updatedAt, sessionId);
};

async function withDatabase(run: (userId: number, otherUserId: number) => void | Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'session-reads-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    appConfigDb.set('session_reads_baseline', '2030-01-01T00:00:00.000Z');
    const userId = Number(userDb.createUser('reader', 'unused-test-hash').id);
    const otherUserId = Number(userDb.createUser('other-reader', 'unused-test-hash').id);
    sessionsDb.createAppSession('old', 'claude', '/workspace/one', 'Old');
    sessionsDb.createAppSession('fresh', 'codex', '/workspace/two', 'Fresh');
    setActivity('old', '2029-12-31 23:59:59');
    setActivity('fresh', '2030-01-02T10:00:00.000Z');
    await run(userId, otherUserId);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('a session nobody opened is unread only past the baseline', async () => {
  await withDatabase((userId) => {
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(userId), ['fresh']);
  });
});

test('reading is per user and lasts until the session has newer activity', async () => {
  await withDatabase((userId, otherUserId) => {
    assert.equal(sessionReadsDb.markRead(userId, 'fresh'), true);
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(userId), []);
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(otherUserId), ['fresh']);

    // The two timestamp forms the column holds, one second apart.
    setActivity('fresh', '2030-01-02 10:00:01');
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(userId), ['fresh']);
    sessionReadsDb.markRead(userId, 'fresh');
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(userId), []);

    closeConnection();
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(userId), [], 'survives a new connection');
  });
});

test('an unknown session is not recorded, and markers go with their session', async () => {
  await withDatabase((userId) => {
    assert.equal(sessionReadsDb.markRead(userId, 'missing'), false);
    sessionReadsDb.markRead(userId, 'fresh');
    getConnection().prepare("DELETE FROM sessions WHERE session_id = 'fresh'").run();
    assert.equal(
      (getConnection().prepare('SELECT COUNT(*) AS total FROM session_reads').get() as { total: number }).total,
      0,
    );
  });
});

test('archived sessions and projects are never unread', async () => {
  await withDatabase((userId) => {
    setActivity('old', '2030-01-03 00:00:00');
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(userId), ['old', 'fresh']);
    sessionsDb.updateSessionIsArchived('old', true);
    projectsDb.updateProjectIsArchived('/workspace/two', true);
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(userId), []);
  });
});

test('migrating again keeps the baseline, and the rollback removes everything it added', async () => {
  await withDatabase(async (userId) => {
    sessionReadsDb.markRead(userId, 'fresh');
    runMigrations(getConnection());
    assert.equal(appConfigDb.get('session_reads_baseline'), '2030-01-01T00:00:00.000Z');
    assert.deepEqual(sessionReadsDb.listUnreadSessionIds(userId), []);

    const rollbackSql = await readFile(
      path.join(import.meta.dirname, '..', 'migrations', 'session-reads.rollback.sql'),
      'utf8',
    );
    getConnection().exec(rollbackSql);
    assert.deepEqual(
      getConnection().prepare("SELECT name FROM sqlite_master WHERE name LIKE '%session_reads%'").all(),
      [],
    );
    assert.equal(appConfigDb.get('session_reads_baseline'), null);
    assert.ok(sessionsDb.getSessionById('fresh'), 'sessions are untouched');

    runMigrations(getConnection());
    assert.ok(appConfigDb.get('session_reads_baseline'), 'can be applied again');
  });
});
