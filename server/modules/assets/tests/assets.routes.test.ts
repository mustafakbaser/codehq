import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { assetsRoutes } from '@/modules/assets/index.js';

async function withAssets(run: (url: string, assetsDir: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'assets-routes-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const assetsDir = path.join(home, '.cloudcli', 'assets');
  await mkdir(assetsDir, { recursive: true });
  const server = express().use(assetsRoutes).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, assetsDir);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

test('the image route serves images only; other attachments still download', async () => {
  await withAssets(async (url, assetsDir) => {
    await writeFile(path.join(assetsDir, 'shot.png'), 'png');
    await writeFile(path.join(assetsDir, 'drawing.svg'), '<svg/>');
    for (const name of ['page.html', 'page.xhtml', 'feed.xml', 'script.js', 'noextension']) {
      await writeFile(path.join(assetsDir, name), '<script>1</script>');
      const response = await fetch(`${url}/images/${name}`);
      assert.equal(response.status, 415, name);

      const download = await fetch(`${url}/files/${name}`);
      assert.equal(download.status, 200, name);
      assert.match(download.headers.get('content-disposition') ?? '', /^attachment/);
    }

    const image = await fetch(`${url}/images/shot.png`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    const svg = await fetch(`${url}/images/drawing.svg`);
    assert.equal(svg.headers.get('content-disposition'), 'attachment');
  });
});
