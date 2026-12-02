-- Reverts project-settings-trust.migration.ts.
--
-- Stop the server, back up the database, then run (SQLite 3.35 or newer):
--   sqlite3 "$DATABASE_PATH" < server/modules/database/migrations/project-settings-trust.rollback.sql
--
-- Projects and sessions are not touched, but every trust decision is lost. An
-- older server loads each project's own Claude settings without asking. A newer
-- server adds the column again on its next start and then marks every project
-- that exists at that moment as trusted, the restricted ones included. To keep
-- the decisions, note them first:
--   sqlite3 "$DATABASE_PATH" "SELECT project_path, settings_trust FROM projects"
BEGIN IMMEDIATE;
ALTER TABLE projects DROP COLUMN settings_trust;
COMMIT;
