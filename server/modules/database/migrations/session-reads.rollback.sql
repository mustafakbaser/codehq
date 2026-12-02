-- Reverts session-reads.migration.ts.
--
-- Stop the server, back up the database, then run:
--   sqlite3 "$DATABASE_PATH" < server/modules/database/migrations/session-reads.rollback.sql
--
-- Only read markers are lost; sessions and transcripts are not touched. Run it
-- when going back to a version without the migration: a newer server creates
-- the table again on its next start, with a new baseline.
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS idx_session_reads_session;
DROP TABLE IF EXISTS session_reads;
DELETE FROM app_config WHERE key = 'session_reads_baseline';
COMMIT;
