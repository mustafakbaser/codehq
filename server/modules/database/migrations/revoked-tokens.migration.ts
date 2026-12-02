import type { Database } from 'better-sqlite3';

import { REVOKED_TOKENS_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';

/**
 * Creates the list of sign-in tokens that were logged out before they expired.
 * It starts empty, so every token issued before the upgrade keeps working.
 *
 * Used by the database module's migration runner. Safe to run repeatedly.
 * Undo with revoked-tokens.rollback.sql.
 */
export function migrateRevokedTokens(db: Database): void {
  db.transaction(() => {
    db.exec(REVOKED_TOKENS_TABLE_SCHEMA_SQL);
  })();
}
