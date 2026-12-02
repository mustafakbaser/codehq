import { useEffect, useRef } from 'react';

import { api } from '@/shared/api';
import type { ServerEvent } from '@/shared/types';

type UseSessionReadSyncArgs = {
  /** The session on screen, or null when none is. */
  viewedSessionId: string | null;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /** Receives every unread session except the one on screen. */
  onUnreadSessions: (sessionIds: string[]) => void;
};

/** Collapses the burst of events a running turn produces into one read marker. */
const MARK_READ_DELAY_MS = 1000;

const isPageVisible = () => document.visibilityState !== 'hidden';

/**
 * Keeps the sidebar's attention marks in step with the server's read markers,
 * so they survive a reload and clear on every device. A session counts as read
 * only while it is on screen in a visible page.
 */
export function useSessionReadSync({ viewedSessionId, subscribe, onUnreadSessions }: UseSessionReadSyncArgs): void {
  // Read when a response arrives, by which time another session may be open.
  const viewedSessionIdRef = useRef(viewedSessionId);
  viewedSessionIdRef.current = viewedSessionId;
  // Sessions read since the pending refresh began: its response predates those
  // markers and must not bring their marks back.
  const readSinceRefreshRef = useRef(new Set<string>());

  useEffect(() => {
    const readSinceRefresh = readSinceRefreshRef.current;
    let latestRefresh = 0;
    let isDisposed = false;

    const refresh = async () => {
      const refreshId = (latestRefresh += 1);
      readSinceRefresh.clear();
      try {
        const response = await api.unreadSessions();
        if (!response.ok) return;
        const payload = await response.json() as { data?: { sessionIds?: unknown } };
        const sessionIds = payload.data?.sessionIds;
        if (isDisposed || refreshId !== latestRefresh || !Array.isArray(sessionIds)) return;
        onUnreadSessions(sessionIds.filter((id): id is string => (
          typeof id === 'string' && id !== viewedSessionIdRef.current && !readSinceRefresh.has(id)
        )));
      } catch (error) {
        // The marks already shown stay; the next resume or reconnect retries.
        console.error('Failed to load unread sessions:', error);
      }
    };

    const refreshWhenVisible = () => {
      if (isPageVisible()) void refresh();
    };

    void refresh();
    const unsubscribe = subscribe((event) => {
      if (event.kind === 'websocket_reconnected') void refresh();
    });
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      isDisposed = true;
      unsubscribe();
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [onUnreadSessions, subscribe]);

  useEffect(() => {
    if (!viewedSessionId) return undefined;

    const readSinceRefresh = readSinceRefreshRef.current;
    let timer: number | null = null;

    const markRead = () => {
      timer = null;
      readSinceRefresh.add(viewedSessionId);
      // A session the server has not indexed yet answers 404; the events that
      // follow its first message mark it again.
      void Promise.resolve(api.markSessionRead(viewedSessionId)).catch((error: unknown) => {
        console.error('Failed to mark a session as read:', error);
      });
    };
    const scheduleMarkRead = () => {
      if (timer === null && isPageVisible()) {
        timer = window.setTimeout(markRead, MARK_READ_DELAY_MS);
      }
    };
    const markReadWhenVisible = () => {
      if (isPageVisible()) markRead();
    };

    markReadWhenVisible();
    const unsubscribe = subscribe((event) => {
      if (event.sessionId === viewedSessionId) scheduleMarkRead();
    });
    document.addEventListener('visibilitychange', markReadWhenVisible);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', markReadWhenVisible);
      // Leaving within the delay must not turn what was just read into unread.
      if (timer !== null) {
        window.clearTimeout(timer);
        markRead();
      }
    };
  }, [subscribe, viewedSessionId]);
}
