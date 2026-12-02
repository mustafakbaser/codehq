import { notificationPreferencesDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { createNotificationEvent, notifyRunStopped, notifyUserIfEnabled } from '@/modules/notifications/index.js';
import { listLiveClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

type CliSession = Awaited<ReturnType<typeof listLiveClaudeCliSessions>>[number];

type TrackedTurn = {
  startedAt: number;
  /** When the turn began waiting for an answer, or null while it is working. */
  waitingSince: number | null;
  /** One notification per wait, however long it lasts. */
  waitNotified: boolean;
  /** Driven by this app, which reports its own runs; kept for the whole turn. */
  isAppRun: boolean;
};

type CliTurnMonitorDependencies = {
  listSessions: () => Promise<CliSession[]>;
  isAppRun: (providerSessionId: string) => boolean;
  onTurnFinished: (providerSessionId: string) => void;
  onTurnWaiting: (providerSessionId: string) => void;
  now: () => number;
};

const POLL_INTERVAL_MS = 5_000;

/** Shorter turns are watched by the person who typed the prompt. */
const MIN_TURN_MS = 30_000;

/** Someone at the keyboard answers a prompt sooner than this. */
const MIN_WAIT_MS = 15_000;

/**
 * Follows Claude turns that run outside this app and reports the ones worth
 * interrupting somebody for.
 *
 * Exported for its tests; the service below wires it to the real sources.
 */
export function createCliTurnMonitor(dependencies: CliTurnMonitorDependencies) {
  const turns = new Map<string, TrackedTurn>();

  const observe = (session: CliSession, now: number): void => {
    const { providerSessionId, status } = session;
    const turn = turns.get(providerSessionId);

    if (status === 'busy' && !turn) {
      turns.set(providerSessionId, {
        startedAt: now,
        waitingSince: null,
        waitNotified: false,
        isAppRun: dependencies.isAppRun(providerSessionId),
      });
      return;
    }
    if (!turn) {
      return;
    }

    turn.isAppRun ||= dependencies.isAppRun(providerSessionId);

    if (status === 'waiting') {
      turn.waitingSince ??= now;
      if (!turn.isAppRun && !turn.waitNotified && now - turn.waitingSince >= MIN_WAIT_MS) {
        turn.waitNotified = true;
        dependencies.onTurnWaiting(providerSessionId);
      }
      return;
    }

    if (status === 'idle') {
      turns.delete(providerSessionId);
      // Going idle straight from a wait means the prompt was dismissed in the
      // terminal, so somebody is already there.
      if (!turn.isAppRun && turn.waitingSince === null && now - turn.startedAt >= MIN_TURN_MS) {
        dependencies.onTurnFinished(providerSessionId);
      }
      return;
    }

    turn.waitingSince = null;
    turn.waitNotified = false;
  };

  return {
    async poll(): Promise<void> {
      const sessions = await dependencies.listSessions();
      const now = dependencies.now();
      const liveIds = new Set<string>();
      for (const session of sessions) {
        liveIds.add(session.providerSessionId);
        observe(session, now);
      }
      // A process that exited was closed by its user or died; neither is a
      // finished turn.
      for (const providerSessionId of turns.keys()) {
        if (!liveIds.has(providerSessionId)) {
          turns.delete(providerSessionId);
        }
      }
    },
    /** Forgets every turn, so nothing that began while nobody listened is reported later. */
    reset(): void {
      turns.clear();
    },
  };
}

/** The user to notify, or null while the opt-in is off. */
function readSubscribedUserId(): number | null {
  const userId = userDb.getFirstUser()?.id;
  if (!userId) {
    return null;
  }
  const preferences = notificationPreferencesDb.getPreferences(Number(userId));
  return preferences.events.cliTurns ? Number(userId) : null;
}

const monitor = createCliTurnMonitor({
  listSessions: listLiveClaudeCliSessions,
  isAppRun: (providerSessionId) => {
    const session = sessionsDb.getSessionByProviderSessionId(providerSessionId);
    return Boolean(session && chatRunRegistry.getRun(session.session_id)?.status === 'running');
  },
  onTurnFinished: (providerSessionId) => {
    const userId = readSubscribedUserId();
    const session = sessionsDb.getSessionByProviderSessionId(providerSessionId);
    if (userId && session) {
      notifyRunStopped({
        userId,
        provider: 'claude',
        sessionId: session.session_id,
        stopReason: 'Turn finished in the terminal',
      });
    }
  },
  onTurnWaiting: (providerSessionId) => {
    const userId = readSubscribedUserId();
    const session = sessionsDb.getSessionByProviderSessionId(providerSessionId);
    if (userId && session) {
      notifyUserIfEnabled({
        userId,
        event: createNotificationEvent({
          provider: 'claude',
          sessionId: session.session_id,
          kind: 'action_required',
          code: 'agent.notification',
          meta: { message: 'Waiting for you in the terminal' },
          severity: 'warning',
          requiresUserAction: true,
        }),
      });
    }
  },
  now: Date.now,
});

let pollTimer: NodeJS.Timeout | null = null;
let isPolling = false;

async function pollOnce(): Promise<void> {
  // A slow filesystem must not stack polls on top of each other.
  if (isPolling) {
    return;
  }
  isPolling = true;
  try {
    if (readSubscribedUserId() === null) {
      monitor.reset();
      return;
    }
    await monitor.poll();
  } catch (error) {
    console.warn('[WARN] Could not check terminal turns:', error instanceof Error ? error.message : String(error));
  } finally {
    isPolling = false;
  }
}

/** Used by the server entrypoint to report turns that end or wait in a terminal. Never keeps the process alive. */
export function initializeClaudeCliTurnNotifications(): void {
  if (pollTimer) {
    return;
  }
  pollTimer = setInterval(() => void pollOnce(), POLL_INTERVAL_MS);
  pollTimer.unref();
}
