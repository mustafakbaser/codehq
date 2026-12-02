import { getConnection } from '@/modules/database/connection.js';

/** Auth uses this repository to end sign-in tokens before they expire. Times are Unix seconds. */
export const revokedTokensDb = {
  /** Records a logged-out token and drops the rows whose tokens have expired anyway. */
  revoke(tokenHash: string, expiresAt: number, now = Math.floor(Date.now() / 1000)): void {
    const db = getConnection();
    db.transaction(() => {
      db.prepare('DELETE FROM revoked_tokens WHERE expires_at <= ?').run(now);
      db.prepare('INSERT OR IGNORE INTO revoked_tokens (token_hash, expires_at) VALUES (?, ?)')
        .run(tokenHash, expiresAt);
    })();
  },

  isRevoked(tokenHash: string): boolean {
    return getConnection()
      .prepare('SELECT 1 FROM revoked_tokens WHERE token_hash = ?')
      .get(tokenHash) !== undefined;
  },
};
