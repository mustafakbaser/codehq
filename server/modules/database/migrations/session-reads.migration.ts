import type { Database } from 'better-sqlite3';

import { SESSION_READS_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';

/**
 * Creates the session read markers and records when tracking began.
 *
 * The baseline keeps an upgrade from reporting every conversation that already
 * exists as unread: a session nobody has opened yet is unread only when its
 * activity is newer than the baseline. It is written once and never moved.
 *
 * Used by the database module's migration runner. Safe to run repeatedly.
 * Undo with session-reads.rollback.sql.
 */
export function migrateSessionReads(db: Database): void {
  db.transaction(() => {
    db.exec(SESSION_READS_TABLE_SCHEMA_SQL);
    db.prepare(
      "INSERT OR IGNORE INTO app_config (key, value) VALUES ('session_reads_baseline', ?)",
    ).run(new Date().toISOString());
  })();
}
