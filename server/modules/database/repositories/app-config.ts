/**
 * App config repository.
 *
 * Key-value store for application-level configuration that persists
 * across restarts (JWT secret, feature flags, etc.). Values are always
 * stored as strings; callers handle parsing.
 */

import crypto from 'crypto';

import { getConnection } from '@/modules/database/connection.js';

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function readValue(key: string): string | null {
  const row = getConnection()
    .prepare('SELECT value FROM app_config WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export const appConfigDb = {
  /** Returns the stored value for a config key, or null if missing. */
  get(key: string): string | null {
    try {
      return readValue(key);
    } catch {
      // Swallow errors so early-startup reads (e.g. JWT secret) do not crash.
      return null;
    }
  },

  /** Inserts or updates a config key (upsert). */
  set(key: string, value: string): void {
    const db = getConnection();
    db.prepare(
      'INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, value);
  },

  /**
   * Returns the JWT signing secret, generating and persisting one
   * if it does not already exist. This ensures the secret survives
   * server restarts while being created automatically on first boot.
   */
  getOrCreateJwtSecret(): string {
    // Reads that fail must throw here: treating one as "no secret yet" would
    // replace the stored secret and end every session.
    const stored = readValue('jwt_secret');
    if (stored) {
      return stored;
    }

    getConnection()
      .prepare(`
        INSERT INTO app_config (key, value) VALUES ('jwt_secret', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE app_config.value = ''
      `)
      .run(crypto.randomBytes(64).toString('hex'));

    // Read back, so a second process starting at the same time uses the same one.
    const secret = readValue('jwt_secret');
    if (!secret) {
      throw new Error('The token signing secret could not be stored');
    }
    return secret;
  },
};
