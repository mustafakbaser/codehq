import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { LocalServerController } from '../localServer.js';
import { proveLocalServer, readServerMarker } from '../localServerIdentity.js';

const SECRET = 'a'.repeat(64);

// The behavior of the server's health route.
const SERVER_SOURCE = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const secret = crypto.randomBytes(32).toString('hex');
const port = Number(process.env.SERVER_PORT);
const server = http.createServer((request, response) => {
  const nonce = new URL(request.url, 'http://x').searchParams.get('nonce');
  const proof = nonce && crypto.createHmac('sha256', secret)
    .update('cloudcli-local-server|v1|' + nonce + '|' + request.socket.localAddress.replace('::ffff:', '') + '|' + request.socket.localPort)
    .digest('hex');
  response.end(JSON.stringify({ status: 'ok', installMode: 'git', proof }));
});
server.listen(port, process.env.HOST, () => {
  if (process.env.TEST_NO_PROOF) return;
  fs.mkdirSync(path.dirname(process.env.TEST_MARKER), { recursive: true });
  fs.writeFileSync(process.env.TEST_MARKER, JSON.stringify({ port, url: 'http://localhost:' + port, secret }), { mode: 0o600 });
});
process.on('SIGTERM', () => process.exit(0));
`;

function proofFor(secret, nonce, address, port) {
  return crypto.createHmac('sha256', secret)
    .update(`cloudcli-local-server|v1|${nonce}|${address}|${port}`)
    .digest('hex');
}

function genuineHandler(secret) {
  return (request, response) => {
    const nonce = new URL(request.url, 'http://x').searchParams.get('nonce');
    response.end(JSON.stringify({
      status: 'ok',
      installMode: 'git',
      proof: nonce && proofFor(secret, nonce, request.socket.localAddress.replace('::ffff:', ''), request.socket.localPort),
    }));
  };
}

const impostorHandler = (_request, response) => response.end('{"status":"ok","installMode":"npm"}');

async function listen(t, handler, { port = 0, host = '127.0.0.1' } = {}) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  t.after(close);
  return { port: server.address().port, close };
}

/** A controller whose app folder holds a small server and whose home is a temporary folder. */
function makeController(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-server-'));
  const markerPath = path.join(directory, '.cloudcli', 'local-server.json');
  const entry = path.join(directory, 'dist-server', 'server', 'index.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(entry, SERVER_SOURCE);

  const environment = { TEST_MARKER: markerPath, ELECTRON_NODE_PATH: process.execPath };
  const previous = {};
  for (const key of [
    ...Object.keys(environment), 'TEST_NO_PROOF', 'PORT', 'SERVER_PORT', 'CLOUDCLI_SERVER_PORT', 'ELECTRON_DEV_URL',
    'CLOUDCLI_LOCAL_SERVER_URL', 'CLOUDCLI_DESKTOP_LOCAL_SERVER_URL', 'ELECTRON_LOCAL_SERVER_URL', 'ELECTRON_FORCE_OWN_SERVER',
  ]) {
    previous[key] = process.env[key];
    delete process.env[key];
  }
  Object.assign(process.env, environment);

  const lost = [];
  const controller = new LocalServerController({
    appRoot: directory,
    settingsPath: path.join(directory, 'settings.json'),
    appVersion: '0.0.0',
    markerPath,
    onServerLost: () => lost.push(true),
  });
  t.after(async () => {
    await controller.shutdownOwnedServer();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const writeMarker = (marker) => {
    fs.rmSync(markerPath, { force: true });
    fs.writeFileSync(markerPath, JSON.stringify(marker), { mode: 0o600 });
  };
  return { controller, markerPath, writeMarker, lost };
}

const isAlive = async (url) => (await fetch(`${url}/health`)).json();

test('a server of the same user is adopted at the numeric address it proved', async (t) => {
  const { controller, writeMarker } = makeController(t);
  const server = await listen(t, genuineHandler(SECRET));
  writeMarker({ port: server.port, url: `http://localhost:${server.port}`, secret: SECRET });

  assert.equal(controller.getPendingTarget().url, null);
  const target = await controller.getResolvedTarget();
  assert.equal(target.url, `http://127.0.0.1:${server.port}`);
  assert.equal(controller.hasOwnedServer(), false);
});

test('a listener that only looks like a server is not used', async (t) => {
  const { controller, writeMarker } = makeController(t);
  const impostor = await listen(t, impostorHandler);
  writeMarker({ port: impostor.port, url: `http://127.0.0.1:${impostor.port}`, secret: SECRET });

  const target = await controller.getResolvedTarget();
  assert.notEqual(new URL(target.url).port, String(impostor.port));
  assert.equal(controller.hasOwnedServer(), true);
  assert.equal((await isAlive(target.url)).installMode, 'git');
});

test('a listener that forwards the challenge to the real server is not used', async (t) => {
  const { controller, writeMarker } = makeController(t);
  const genuine = await listen(t, genuineHandler(SECRET));
  let relayed = 0;
  const impostor = await listen(t, async (request, response) => {
    relayed += 1;
    response.end(await (await fetch(`http://127.0.0.1:${genuine.port}${request.url}`)).text());
  });
  writeMarker({ port: impostor.port, url: `http://127.0.0.1:${impostor.port}`, secret: SECRET });

  assert.equal(await proveLocalServer(`http://127.0.0.1:${impostor.port}`, SECRET), null);
  assert.equal(await proveLocalServer(`http://127.0.0.1:${genuine.port}`, SECRET), `http://127.0.0.1:${genuine.port}`);
  const target = await controller.getResolvedTarget();
  assert.ok(relayed > 0);
  assert.notEqual(new URL(target.url).port, String(impostor.port));
});

test('a listener on the other loopback address does not get the page', async (t) => {
  const { controller, writeMarker } = makeController(t);
  let impostor;
  try {
    impostor = await listen(t, impostorHandler, { host: '::1' });
  } catch {
    t.skip('no IPv6 loopback');
    return;
  }
  await listen(t, genuineHandler(SECRET), { port: impostor.port });
  writeMarker({ port: impostor.port, url: `http://localhost:${impostor.port}`, secret: SECRET });
  assert.equal((await controller.getResolvedTarget()).url, `http://127.0.0.1:${impostor.port}`);
});

test('a listener that takes the port of a server that ended is not used', async (t) => {
  const { controller, writeMarker, lost } = makeController(t);
  const server = await listen(t, genuineHandler(SECRET));
  writeMarker({ port: server.port, url: `http://127.0.0.1:${server.port}`, secret: SECRET });
  const first = await controller.getResolvedTarget();

  await server.close();
  await listen(t, impostorHandler, { port: server.port });

  const second = await controller.getResolvedTarget();
  assert.notEqual(second.url, first.url);
  assert.equal(controller.hasOwnedServer(), true);
  assert.equal(lost.length, 1);
});

test('the known URL is dropped when the app\'s own server exits', async (t) => {
  const { controller, lost } = makeController(t);
  process.env.ELECTRON_FORCE_OWN_SERVER = '1';
  await controller.getResolvedTarget();
  controller.ownedServerProcess.kill('SIGKILL');
  for (let i = 0; i < 200 && controller.getLocalServerUrl(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(controller.getLocalServerUrl(), null);
  assert.equal(controller.hasOwnedServer(), false);
  assert.equal(lost.length, 1);
});

test('another server replacing the marker does not disturb the one in use', async (t) => {
  const { controller, writeMarker } = makeController(t);
  const server = await listen(t, genuineHandler(SECRET));
  writeMarker({ port: server.port, url: `http://127.0.0.1:${server.port}`, secret: SECRET });
  const first = await controller.getResolvedTarget();

  const other = await listen(t, genuineHandler('b'.repeat(64)));
  writeMarker({ port: other.port, url: `http://127.0.0.1:${other.port}`, secret: 'b'.repeat(64) });
  assert.equal((await controller.getResolvedTarget()).url, first.url);
});

test('an older server that cannot prove itself keeps its port and an own one starts elsewhere', async (t) => {
  const { controller, writeMarker } = makeController(t);
  // It listens on every address, as a server started from the command line does.
  // The default port is the one the app would pick, if this computer has it free.
  const older = await listen(t, impostorHandler, { host: '0.0.0.0', port: 3001 })
    .catch(() => listen(t, impostorHandler, { host: '0.0.0.0' }));
  writeMarker({ port: older.port, url: `http://localhost:${older.port}` });

  const target = await controller.getResolvedTarget();
  assert.notEqual(new URL(target.url).port, String(older.port));
  assert.equal((await isAlive(`http://127.0.0.1:${older.port}`)).installMode, 'npm');
});

test('concurrent requests start one server', async (t) => {
  const { controller } = makeController(t);
  process.env.ELECTRON_FORCE_OWN_SERVER = '1';
  const [first, second] = await Promise.all([controller.getResolvedTarget(), controller.getResolvedTarget()]);
  assert.equal(first.url, second.url);
});

test('an own server that ends during startup is reported at once', async (t) => {
  const { controller } = makeController(t);
  process.env.ELECTRON_FORCE_OWN_SERVER = '1';
  fs.writeFileSync(path.join(controller.appRoot, 'dist-server', 'server', 'index.js'), 'process.exit(3)');
  const startedAt = Date.now();
  await assert.rejects(controller.getResolvedTarget(), /did not become ready/);
  assert.ok(Date.now() - startedAt < 10_000);
  assert.equal(controller.getLocalServerUrl(), null);
});

test('a running own server that stops answering is neither loaded nor replaced', async (t) => {
  const { controller } = makeController(t);
  process.env.ELECTRON_FORCE_OWN_SERVER = '1';
  await controller.getResolvedTarget();
  const child = controller.ownedServerProcess;
  controller.localServerSecret = 'c'.repeat(64);
  await assert.rejects(controller.getResolvedTarget(), /not responding/);
  assert.equal(controller.ownedServerProcess, child);
});

test('a marker secret others could have read or written is ignored', { skip: process.platform === 'win32' }, async (t) => {
  const { markerPath, writeMarker } = makeController(t);
  writeMarker({ port: 3001, url: 'http://localhost:3001', secret: SECRET });
  assert.equal((await readServerMarker(markerPath)).secret, SECRET);
  fs.chmodSync(markerPath, 0o644);
  assert.equal((await readServerMarker(markerPath)).secret, null);
  fs.writeFileSync(markerPath, 'not json');
  assert.equal(await readServerMarker(markerPath), null);
});

test('the health answer is bounded in size and time', async (t) => {
  const large = await listen(t, (_request, response) => response.end('x'.repeat(64 * 1024)));
  assert.equal(await proveLocalServer(`http://127.0.0.1:${large.port}`, SECRET), null);

  const dripping = net.createServer((socket) => {
    const timer = setInterval(() => socket.write('HTTP/1.1 200 OK\r\n'), 50);
    socket.on('close', () => clearInterval(timer));
    socket.on('error', () => {});
  });
  await new Promise((resolve) => dripping.listen(0, '127.0.0.1', resolve));
  t.after(() => dripping.close());
  const startedAt = Date.now();
  assert.equal(await proveLocalServer(`http://127.0.0.1:${dripping.address().port}`, SECRET, 200), null);
  assert.ok(Date.now() - startedAt < 2000);
});
