import type { Database } from 'better-sqlite3';

/**
 * Adds the mark "this session name is only the placeholder made from the first
 * message", which lets the provider's own title replace it once.
 *
 * Sessions that exist when the column is added get 0, so they keep their names.
 *
 * Used by the database module's migration runner. Safe to run repeatedly: a
 * table that already has the column, a new installation's included, is left as
 * it is. Undo with session-name-placeholder.rollback.sql.
 */
export function migrateSessionNamePlaceholder(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
  if (columns.some((column) => column.name === 'name_is_provisional')) {
    return;
  }

  db.exec('ALTER TABLE sessions ADD COLUMN name_is_provisional BOOLEAN DEFAULT 0');
}
