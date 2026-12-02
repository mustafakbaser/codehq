-- Reverts revoked-tokens.migration.ts.
--
-- Stop the server, back up the database, then run:
--   sqlite3 "$DATABASE_PATH" < server/modules/database/migrations/revoked-tokens.rollback.sql
--
-- Accounts and sessions are not touched, but a token that was logged out is
-- accepted again until it expires (7 days at most). Run it when going back to a
-- version without the migration: a newer server creates the table again, empty,
-- on its next start.
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS idx_revoked_tokens_expires_at;
DROP TABLE IF EXISTS revoked_tokens;
COMMIT;
