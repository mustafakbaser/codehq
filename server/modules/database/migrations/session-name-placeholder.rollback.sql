-- Reverts session-name-placeholder.migration.ts.
--
-- Stop the server, back up the database, then run (SQLite 3.35 or newer):
--   sqlite3 "$DATABASE_PATH" < server/modules/database/migrations/session-name-placeholder.rollback.sql
--
-- Sessions and their current names are not touched. Only the mark that a name
-- is still a placeholder is lost: a newer server adds the column again on its
-- next start and then treats every existing name as final.
BEGIN IMMEDIATE;
ALTER TABLE sessions DROP COLUMN name_is_provisional;
COMMIT;
