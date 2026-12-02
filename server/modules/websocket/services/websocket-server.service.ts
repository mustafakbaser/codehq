import type { Server as HttpServer } from 'node:http';

import { WebSocket, WebSocketServer, type VerifyClientCallbackSync } from 'ws';

import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { verifyWebSocketClient } from '@/modules/websocket/services/websocket-auth.service.js';
import { handlePluginWsProxy } from '@/modules/websocket/services/plugin-websocket-proxy.service.js';
import { handleShellConnection } from '@/modules/websocket/services/shell-websocket.service.js';
import { handleDesktopNotificationsConnection } from '@/modules/notifications/index.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

type WebSocketServerDependencies = {
  verifyClient: Parameters<typeof verifyWebSocketClient>[1];
  chat: Parameters<typeof handleChatConnection>[2];
  shell: Parameters<typeof handleShellConnection>[1];
  getPluginPort: Parameters<typeof handlePluginWsProxy>[2];
  /** Reports the hash of each token that is logged out. */
  onTokenRevoked: (listener: (tokenHash: string) => void) => void;
};

/** Close code of a socket whose sign-in token was logged out or expired. */
const SESSION_ENDED_CLOSE_CODE = 4401;
const SESSION_ENDED_GRACE_MS = 1_000;
// The longest delay a timer accepts.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function closeEndedSession(ws: WebSocket): void {
  ws.close(SESSION_ENDED_CLOSE_CODE, 'Session ended');
  // A peer that does not answer the close frame could go on sending.
  setTimeout(() => ws.terminate(), SESSION_ENDED_GRACE_MS).unref();
}

/**
 * Returns a function that binds an accepted socket to the token it was opened
 * with: the upgrade is the only time the token is checked, so the socket is
 * closed when the token is logged out or expires. Platform sockets have none.
 */
function createTokenSocketTracker(onTokenRevoked: WebSocketServerDependencies['onTokenRevoked']) {
  const socketsByToken = new Map<string, Set<WebSocket>>();

  onTokenRevoked((tokenHash) => {
    for (const ws of socketsByToken.get(tokenHash) ?? []) {
      closeEndedSession(ws);
    }
  });

  return (ws: WebSocket, user: AuthenticatedWebSocketRequest['user']): void => {
    const { tokenHash, tokenExpiresAt } = user ?? {};
    if (typeof tokenHash !== 'string') {
      return;
    }

    const sockets = socketsByToken.get(tokenHash) ?? new Set<WebSocket>();
    sockets.add(ws);
    socketsByToken.set(tokenHash, sockets);

    const expiryTimer = typeof tokenExpiresAt === 'number'
      ? setTimeout(
          () => closeEndedSession(ws),
          Math.min(Math.max(0, tokenExpiresAt * 1000 - Date.now()), MAX_TIMER_DELAY_MS),
        )
      : null;
    expiryTimer?.unref();

    ws.on('close', () => {
      if (expiryTimer) {
        clearTimeout(expiryTimer);
      }
      sockets.delete(ws);
      if (sockets.size === 0 && socketsByToken.get(tokenHash) === sockets) {
        socketsByToken.delete(tokenHash);
      }
    });
  };
}

/**
 * Used by this module's websocket gateway to keep active transports alive and
 * close half-open connections so their route-specific clients can reconnect.
 */
export function attachWebSocketHeartbeat(
  ws: WebSocket,
  intervalMs = 30_000,
  scheduler = {
    setInterval,
    clearInterval,
  },
): () => void {
  let isAlive = true;
  let stopped = false;

  const markAlive = () => {
    isAlive = true;
  };

  const stopHeartbeat = () => {
    if (stopped) {
      return;
    }

    stopped = true;
    scheduler.clearInterval(heartbeat);
    ws.off('pong', markAlive);
    ws.off('close', stopHeartbeat);
    ws.off('error', stopHeartbeat);
  };

  ws.on('pong', markAlive);
  ws.on('close', stopHeartbeat);
  ws.on('error', stopHeartbeat);

  const heartbeat = scheduler.setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }

    // A socket that did not answer the previous ping is half-open from the
    // server's perspective. Terminating it emits close and lets clients resume.
    if (!isAlive) {
      stopHeartbeat();
      ws.terminate();
      return;
    }

    isAlive = false;
    try {
      ws.ping();
    } catch {
      stopHeartbeat();
      ws.terminate();
    }
  }, intervalMs);

  return stopHeartbeat;
}

/**
 * Creates and wires the server-wide websocket gateway used for chat, shell, and
 * plugin proxy routes. Exported through the websocket module for server startup.
 */
export function createWebSocketServer(
  server: HttpServer,
  dependencies: WebSocketServerDependencies
): WebSocketServer {
  const wss = new WebSocketServer({
    server,
    verifyClient: ((
      info: Parameters<VerifyClientCallbackSync<AuthenticatedWebSocketRequest>>[0]
    ) => verifyWebSocketClient(info, dependencies.verifyClient)),
  });

  const trackTokenSocket = createTokenSocketTracker(dependencies.onTokenRevoked);

  wss.on('connection', (ws, request) => {
    attachWebSocketHeartbeat(ws);

    const incomingRequest = request as AuthenticatedWebSocketRequest;
    trackTokenSocket(ws, incomingRequest.user);
    const url = incomingRequest.url ?? '/';
    const pathname = new URL(url, 'http://localhost').pathname;

    if (pathname === '/shell') {
      handleShellConnection(ws, dependencies.shell);
      return;
    }

    if (pathname === '/ws') {
      handleChatConnection(ws, incomingRequest, dependencies.chat);
      return;
    }

    if (pathname === '/desktop-notifications') {
      handleDesktopNotificationsConnection(ws, incomingRequest);
      return;
    }

    if (pathname.startsWith('/plugin-ws/')) {
      handlePluginWsProxy(ws, pathname, dependencies.getPluginPort);
      return;
    }

    console.log('[WARN] Unknown WebSocket path:', pathname);
    ws.close();
  });

  return wss;
}
