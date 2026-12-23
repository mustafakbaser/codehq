import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { runMigrations } from '@/modules/database/migrations.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

test('the placeholder migration keeps existing names final, and its rollback removes only the column', async () => {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'session-name-placeholder-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    const db = getConnection();
    sessionsDb.createAppSession('existing', 'claude', '/workspace/app', 'Look into the most', true);
    assert.equal(sessionsDb.getSessionById('existing')?.name_is_provisional, 1);

    db.exec(await readFile(
      new URL('../migrations/session-name-placeholder.rollback.sql', import.meta.url),
      'utf8',
    ));
    const columns = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
    assert.equal(columns.some((column) => column.name === 'name_is_provisional'), false);
    assert.deepEqual(
      db.prepare('SELECT session_id, custom_name FROM sessions').all(),
      [{ session_id: 'existing', custom_name: 'Look into the most' }],
    );

    runMigrations(db);
    assert.equal(sessionsDb.getSessionById('existing')?.name_is_provisional, 0);

    // Later starts must not touch the mark of a session named since.
    sessionsDb.createAppSession('new', 'claude', '/workspace/app', 'Can we make it', true);
    runMigrations(db);
    assert.equal(sessionsDb.getSessionById('new')?.name_is_provisional, 1);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
