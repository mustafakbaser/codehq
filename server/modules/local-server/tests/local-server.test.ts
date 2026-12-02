import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import cors from 'cors';
import express from 'express';

import { createHealthRouter } from '../local-server.routes.js';
import { createLocalServerIdentityService } from '../local-server-identity.service.js';

async function createIdentity(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'local-server-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const markerPath = path.join(directory, '.cloudcli', 'local-server.json');
  const create = (pid: number) => createLocalServerIdentityService({
    markerPath,
    pid,
    appRoot: '/app',
    installMode: 'git',
  });
  return { markerPath, create };
}

const LISTENER = { host: '127.0.0.1', port: 3001, url: 'http://localhost:3001' };

test('the marker is readable by its owner only, also when an older wider one exists', async (t) => {
  const { markerPath, create } = await createIdentity(t);
  await create(1).publishMarker(LISTENER);
  await writeFile(markerPath, '{"pid":1}');
  await chmod(markerPath, 0o644);

  await create(2).publishMarker(LISTENER);

  if (process.platform !== 'win32') {
    assert.equal((await stat(markerPath)).mode & 0o777, 0o600);
  }
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  assert.equal(marker.pid, 2);
  assert.equal(marker.port, 3001);
  assert.match(marker.secret, /^[0-9a-f]{64}$/);
});

test('every process uses its own secret', async (t) => {
  const { markerPath, create } = await createIdentity(t);
  await create(1).publishMarker(LISTENER);
  const first = JSON.parse(await readFile(markerPath, 'utf8')).secret;
  await create(2).publishMarker(LISTENER);
  const second = JSON.parse(await readFile(markerPath, 'utf8')).secret;
  assert.notEqual(first, second);
});

test('a server leaves the marker of the server that replaced it', async (t) => {
  const { markerPath, create } = await createIdentity(t);
  const first = create(1);
  const second = create(2);
  await first.publishMarker(LISTENER);
  await second.publishMarker(LISTENER);

  await first.removeMarker();
  assert.equal(JSON.parse(await readFile(markerPath, 'utf8')).pid, 2);

  await second.removeMarker();
  await assert.rejects(stat(markerPath), { code: 'ENOENT' });
  await second.removeMarker();
});

test('the proof covers the challenge, the address and the port', async (t) => {
  const { create } = await createIdentity(t);
  const identity = create(1);
  const challenge = randomBytes(32).toString('hex');
  const proof = identity.createProof({ challenge, localAddress: '127.0.0.1', localPort: 3001 });

  assert.match(String(proof), /^[0-9a-f]{64}$/);
  assert.equal(identity.createProof({ challenge, localAddress: '::ffff:127.0.0.1', localPort: 3001 }), proof);
  assert.notEqual(identity.createProof({ challenge, localAddress: '::1', localPort: 3001 }), proof);
  assert.notEqual(identity.createProof({ challenge, localAddress: '127.0.0.1', localPort: 3002 }), proof);
  assert.notEqual(
    identity.createProof({ challenge: randomBytes(32).toString('hex'), localAddress: '127.0.0.1', localPort: 3001 }),
    proof,
  );
});

test('text that is not a challenge is never signed', async (t) => {
  const { create } = await createIdentity(t);
  const identity = create(1);
  for (const challenge of [undefined, '', 'abc', ['a'.repeat(64)], { a: 1 }, `${'a'.repeat(64)}|127.0.0.1`, 'a'.repeat(129)]) {
    assert.equal(identity.createProof({ challenge, localAddress: '127.0.0.1', localPort: 3001 }), null);
  }
  assert.equal(identity.createProof({ challenge: 'a'.repeat(64), localAddress: undefined, localPort: 3001 }), null);
});

test('GET /health keeps its fields and proves the socket it answered on', async (t) => {
  const { markerPath, create } = await createIdentity(t);
  const identity = create(1);
  await identity.publishMarker(LISTENER);
  const { secret } = JSON.parse(await readFile(markerPath, 'utf8'));

  const app = express();
  app.use(cors());
  app.use('/health', createHealthRouter(identity, { installMode: 'git', version: '9.9.9' }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  const plain = await fetch(`${origin}/health`, { headers: { Origin: 'https://elsewhere.example' } });
  assert.equal(plain.headers.get('access-control-allow-origin'), null);
  assert.equal(plain.headers.get('cache-control'), 'no-store');
  const body = await plain.json() as Record<string, unknown>;
  assert.equal(body.status, 'ok');
  assert.equal(body.installMode, 'git');
  assert.equal(body.version, '9.9.9');
  assert.equal('proof' in body, false);
  assert.equal(JSON.stringify(body).includes(secret), false);

  const nonce = randomBytes(32).toString('hex');
  const proven = await (await fetch(`${origin}/health?nonce=${nonce}`)).json() as Record<string, unknown>;
  assert.equal(
    proven.proof,
    createHmac('sha256', secret).update(`cloudcli-local-server|v1|${nonce}|127.0.0.1|${port}`).digest('hex'),
  );
});
