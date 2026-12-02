import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { WebSocket } from 'ws';

import { createWebSocketServer } from '@/modules/websocket/services/websocket-server.service.js';

type ServerDependencies = Parameters<typeof createWebSocketServer>[1];
type User = NonNullable<ReturnType<ServerDependencies['verifyClient']['authenticateWebSocket']>>;

type Gateway = { port: number; revoke: (tokenHash: string) => void };

async function withGateway(
  options: { isPlatform?: boolean; user?: User | null; isOriginAllowed?: () => boolean; pluginPort?: number },
  run: (gateway: Gateway) => Promise<void>,
): Promise<void> {
  const server = http.createServer((_req, res) => res.end('alive'));
  const listeners: Array<(tokenHash: string) => void> = [];
  const wss = createWebSocketServer(server, {
    verifyClient: {
      isPlatform: options.isPlatform ?? false,
      authenticateWebSocket: () => options.user ?? null,
      isOriginAllowed: options.isOriginAllowed ?? (() => true),
    },
    chat: {} as never,
    shell: {} as never,
    getPluginPort: () => options.pluginPort ?? null,
    onTokenRevoked: (listener) => listeners.push(listener),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run({ port, revoke: (tokenHash) => listeners.forEach((listener) => listener(tokenHash)) });
  } finally {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function isRefused(url: string, headers: Record<string, string> = {}): Promise<boolean> {
  const socket = new WebSocket(url, { headers });
  const opened = await new Promise<boolean>((resolve) => {
    socket.on('open', () => resolve(true));
    socket.on('error', () => resolve(false));
  });
  socket.terminate();
  return !opened;
}

async function sendUpgrade(port: number, target: string): Promise<string> {
  const socket = net.connect(port, '127.0.0.1');
  socket.setEncoding('utf8');
  let response = '';
  socket.on('data', (chunk: string) => { response += chunk; });
  socket.on('error', () => undefined);
  socket.write(
    `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
      + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n',
  );
  await once(socket, 'close');
  return response;
}

test('an upgrade with an unparsable target is refused and the server keeps serving', async () => {
  await withGateway({}, async ({ port }) => {
    for (const target of ['//', 'http://[']) {
      assert.match(await sendUpgrade(port, target), /^HTTP\/1\.1 401 /, target);
    }
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'alive');
  });
});

test('an upgrade from a page that is not allowed is refused even with a valid token', async () => {
  await withGateway({ user: { userId: 1 }, isOriginAllowed: () => false }, async ({ port }) => {
    assert.equal(await isRefused(`ws://127.0.0.1:${port}/desktop-notifications?token=x`), true);
  });
});

test('platform mode needs the app page\'s Origin, except for the desktop notification socket', async () => {
  await withGateway({ isPlatform: true, user: { id: 1 } }, async ({ port }) => {
    const origin = { Origin: `http://127.0.0.1:${port}` };
    for (const path of ['/ws', '/shell', '/plugin-ws/x']) {
      assert.equal(await isRefused(`ws://127.0.0.1:${port}${path}`), true, path);
    }
    assert.equal(await isRefused(`ws://127.0.0.1:${port}/desktop-notifications`), false);
    assert.equal(await isRefused(`ws://127.0.0.1:${port}/desktop-notifications`, origin), false);
    assert.equal(await isRefused(`ws://127.0.0.1:${port}/ws`, origin), false);
  });
});

test('logging a token out closes the sockets it opened and no other', async () => {
  await withGateway({ user: { userId: 1, tokenHash: 'hash-a' } }, async ({ port, revoke }) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/desktop-notifications?token=x`);
    await once(socket, 'open');
    revoke('hash-b');
    revoke('hash-a');
    const [code] = await once(socket, 'close') as [number];
    assert.equal(code, 4401);
  });
});

test('a socket is closed when its token expires', async () => {
  await withGateway(
    { user: { userId: 1, tokenHash: 'hash-a', tokenExpiresAt: Date.now() / 1000 + 0.2 } },
    async ({ port }) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/desktop-notifications?token=x`);
      await once(socket, 'open');
      const [code] = await once(socket, 'close') as [number];
      assert.equal(code, 4401);
    },
  );
});

test('a plugin that reports an impossible port is closed, not thrown on', async () => {
  for (const pluginPort of [70_000, -1, 1.5]) {
    await withGateway({ user: { userId: 1 }, pluginPort }, async ({ port }) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/plugin-ws/demo?token=x`);
      const [code] = await once(socket, 'close') as [number];
      assert.equal(code, 4502, String(pluginPort));
      assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'alive');
    });
  }
});

test('a client that leaves while the plugin connection is being opened ends it', async () => {
  // Accepts the connection but never answers the WebSocket handshake.
  const sockets: net.Socket[] = [];
  const plugin = net.createServer((socket) => sockets.push(socket));
  await new Promise<void>((resolve) => plugin.listen(0, '127.0.0.1', resolve));
  const pluginPort = (plugin.address() as AddressInfo).port;
  try {
    await withGateway({ user: { userId: 1 }, pluginPort }, async ({ port }) => {
      const upstreamAccepted = once(plugin, 'connection') as Promise<[net.Socket]>;
      const client = new WebSocket(`ws://127.0.0.1:${port}/plugin-ws/demo?token=x`);
      await once(client, 'open');
      const [upstream] = await upstreamAccepted;
      upstream.resume();
      const upstreamClosed = once(upstream, 'close');
      client.close();
      await upstreamClosed;
    });
  } finally {
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => plugin.close(resolve));
  }
});
