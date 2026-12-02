import { getConnection } from '@/modules/database/connection.js';

/** Newest sessions first; a list this long is already more than a person will work through. */
const MAX_UNREAD_SESSIONS = 500;

/** Providers uses this repository to remember, per user, how far each session has been read. */
export const sessionReadsDb = {
  /**
   * Visible sessions with activity newer than the user's marker. Timestamps are
   * compared through julianday because the column holds both SQLite and ISO forms.
   */
  listUnreadSessionIds(userId: number): string[] {
    const rows = getConnection().prepare(`
      SELECT sessions.session_id
      FROM sessions
      LEFT JOIN projects ON projects.project_path = sessions.project_path
      LEFT JOIN session_reads
        ON session_reads.session_id = sessions.session_id AND session_reads.user_id = ?
      WHERE sessions.isArchived = 0
        AND COALESCE(projects.isArchived, 0) = 0
        AND julianday(COALESCE(sessions.updated_at, sessions.created_at)) > julianday(COALESCE(
          session_reads.read_at,
          (SELECT value FROM app_config WHERE key = 'session_reads_baseline')
        ))
      ORDER BY julianday(COALESCE(sessions.updated_at, sessions.created_at)) DESC
      LIMIT ?
    `).all(userId, MAX_UNREAD_SESSIONS) as Array<{ session_id: string }>;
    return rows.map((row) => row.session_id);
  },

  /** Moves the marker to the session's latest activity. Returns false when there is no such session. */
  markRead(userId: number, sessionId: string): boolean {
    const result = getConnection().prepare(`
      INSERT INTO session_reads (user_id, session_id, read_at)
      SELECT ?, session_id, COALESCE(updated_at, created_at) FROM sessions WHERE session_id = ?
      ON CONFLICT(user_id, session_id) DO UPDATE SET read_at = excluded.read_at
    `).run(userId, sessionId);
    return result.changes > 0;
  },
};
