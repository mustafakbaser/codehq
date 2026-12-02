import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { proveLocalServer, readServerMarker } from '../localServerIdentity.js';
// Needs the server's module resolution, so these tests run through tsx like the server's.
import { createLocalServerIdentityService } from '../../server/modules/local-server/local-server-identity.service.ts';
import { createHealthRouter } from '../../server/modules/local-server/local-server.routes.ts';

const express = createRequire(import.meta.url)('express');

test('the app accepts the proof of the server it ships with, on every address it listens on', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-server-contract-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const markerPath = path.join(directory, 'local-server.json');
  const identity = createLocalServerIdentityService({ markerPath, pid: process.pid, appRoot: '/app', installMode: 'git' });
  const app = express();
  app.use('/health', createHealthRouter(identity, { installMode: 'git', version: '1.0.0' }));

  for (const host of ['127.0.0.1', '0.0.0.0', '::']) {
    const server = http.createServer(app);
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, host, resolve);
      });
    } catch {
      continue;
    }
    const { port } = server.address();
    await identity.publishMarker({ host, port, url: `http://localhost:${port}` });
    const marker = await readServerMarker(markerPath);
    assert.equal(marker.port, port);
    assert.equal(await proveLocalServer(`http://127.0.0.1:${port}`, marker.secret), `http://127.0.0.1:${port}`, host);
    assert.equal(await proveLocalServer(`http://127.0.0.1:${port}`, 'b'.repeat(64)), null);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
