import type { Database } from 'better-sqlite3';

/**
 * Adds the answer to "may this project's own Claude settings be loaded?".
 *
 * Projects that exist when the column is added were already running with their
 * settings, so they stay trusted. Every project added later starts undecided.
 * The column is created and filled in one transaction, so a crash in between
 * cannot leave an existing project undecided.
 *
 * Used by the database module's migration runner. Safe to run repeatedly: a
 * table that already has the column, a new installation's included, is left as
 * it is. Undo with project-settings-trust.rollback.sql.
 */
export function migrateProjectSettingsTrust(db: Database): void {
  db.transaction(() => {
    const columns = db.prepare('PRAGMA table_info(projects)').all() as { name: string }[];
    if (columns.some((column) => column.name === 'settings_trust')) {
      return;
    }

    db.exec(`
      ALTER TABLE projects ADD COLUMN settings_trust TEXT NOT NULL DEFAULT 'undecided'
        CHECK (settings_trust IN ('undecided', 'trusted', 'restricted'))
    `);
    db.exec("UPDATE projects SET settings_trust = 'trusted'");
  })();
}
