import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { runMigrations } from '@/modules/database/migrations.js';
import { revokedTokensDb } from '@/modules/database/repositories/revoked-tokens.db.js';

async function withDatabase(run: () => void | Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'revoked-tokens-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    await run();
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

const countRows = () =>
  (getConnection().prepare('SELECT COUNT(*) AS total FROM revoked_tokens').get() as { total: number }).total;

test('a revoked token is refused across connections, and revoking twice is harmless', async () => {
  await withDatabase(() => {
    assert.equal(revokedTokensDb.isRevoked('hash-a'), false);
    revokedTokensDb.revoke('hash-a', 2_000, 1_000);
    revokedTokensDb.revoke('hash-a', 2_000, 1_000);
    closeConnection();
    assert.equal(revokedTokensDb.isRevoked('hash-a'), true);
    assert.equal(revokedTokensDb.isRevoked('hash-b'), false);
    assert.equal(countRows(), 1);
  });
});

test('rows of expired tokens are purged when another token is revoked', async () => {
  await withDatabase(() => {
    revokedTokensDb.revoke('old', 1_500, 1_000);
    revokedTokensDb.revoke('current', 3_000, 2_000);
    assert.equal(revokedTokensDb.isRevoked('old'), false);
    assert.equal(revokedTokensDb.isRevoked('current'), true);
    assert.equal(countRows(), 1);
  });
});

test('migrating again keeps the list, and the rollback removes everything it added', async () => {
  await withDatabase(async () => {
    revokedTokensDb.revoke('kept', 9_999_999_999);
    runMigrations(getConnection());
    assert.equal(revokedTokensDb.isRevoked('kept'), true);

    getConnection().exec(await readFile(
      path.join(import.meta.dirname, '..', 'migrations', 'revoked-tokens.rollback.sql'),
      'utf8',
    ));
    assert.deepEqual(
      getConnection().prepare("SELECT name FROM sqlite_master WHERE name LIKE '%revoked_tokens%'").all(),
      [],
    );

    runMigrations(getConnection());
    assert.equal(countRows(), 0, 'can be applied again');
  });
});
