import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ServerInstaller } from '../serverInstaller.js';

const VERSION = '1.2.3';
const TAG = 'bundle-1';
const IS_WINDOWS = process.platform === 'win32';

function makeTempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'server-installer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Packs a bundle; `prepare` can add unusual entries. */
function makeArchive(t, prepare = () => {}, content = 'console.log("server")') {
  const directory = makeTempDir(t);
  const stage = path.join(directory, 'stage');
  fs.mkdirSync(path.join(stage, 'dist-server', 'server'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'dist-server', 'server', 'index.js'), content);
  prepare(stage);
  const archivePath = path.join(directory, 'bundle.tar.gz');
  execFileSync('tar', ['-czf', archivePath, '-C', stage, '.']);
  return fs.readFileSync(archivePath);
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function serveRelease(t, archive, checksum = sha256(archive)) {
  return serve(t, (request, response) => {
    if (request.url.endsWith('.tar.gz.sha256')) response.end(`${checksum}  bundle\n`);
    else response.end(archive);
  });
}

function makeInstaller(t, options) {
  const installRoot = path.join(makeTempDir(t), 'server');
  return new ServerInstaller({
    version: VERSION,
    platform: 'linux',
    arch: 'x64',
    installRoot,
    bundleReleaseTag: TAG,
    ...options,
  });
}

function assertNothingInstalled(installer) {
  assert.equal(fs.existsSync(installer.getVersionDir()), false);
  assert.deepEqual(fs.readdirSync(installer.installRoot), []);
}

test('installs a bundle whose checksum matches and reuses it', async (t) => {
  const archive = makeArchive(t);
  let downloads = 0;
  const bundleBaseUrl = await serve(t, (request, response) => {
    downloads += 1;
    response.end(request.url.endsWith('.sha256') ? sha256(archive) : archive);
  });
  const installer = makeInstaller(t, { bundleBaseUrl });

  const entry = await installer.ensureInstalled();
  assert.equal(fs.readFileSync(entry, 'utf8'), 'console.log("server")');
  assert.deepEqual(fs.readdirSync(installer.installRoot), [VERSION]);

  await installer.ensureInstalled();
  assert.equal(downloads, 2);

  const otherRelease = new ServerInstaller({
    version: VERSION, platform: 'linux', arch: 'x64', installRoot: installer.installRoot, bundleReleaseTag: 'bundle-2', bundleBaseUrl,
  });
  assert.equal(await otherRelease.isInstalled(), false);
});

test('a bundle replaced together with its checksum file is refused by an app that carries a digest', async (t) => {
  const genuine = makeArchive(t);
  const replaced = makeArchive(t, undefined, 'console.log("replaced")');
  const bundleBaseUrl = await serveRelease(t, replaced);

  const installer = makeInstaller(t, { bundleBaseUrl, bundleDigests: { 'linux-x64': sha256(genuine) } });
  await assert.rejects(installer.ensureInstalled(), /Checksum mismatch/);
  assertNothingInstalled(installer);

  const otherPlatform = makeInstaller(t, { bundleBaseUrl, bundleDigests: { 'mac-arm64': sha256(genuine) } });
  await assert.rejects(otherPlatform.ensureInstalled(), /has no server bundle for linux-x64/);

  const matching = makeInstaller(t, { bundleBaseUrl, bundleDigests: { 'linux-x64': sha256(replaced) } });
  await matching.ensureInstalled();
  const repinned = new ServerInstaller({
    version: VERSION, platform: 'linux', arch: 'x64', installRoot: matching.installRoot, bundleReleaseTag: TAG, bundleBaseUrl,
    bundleDigests: { 'linux-x64': sha256(genuine) },
  });
  assert.equal(await repinned.isInstalled(), false);
});

test('a missing, malformed or wrong checksum installs nothing', async (t) => {
  const archive = makeArchive(t);
  for (const checksum of ['', 'not-a-digest', sha256('other')]) {
    const installer = makeInstaller(t, { bundleBaseUrl: await serveRelease(t, archive, checksum) });
    await assert.rejects(installer.ensureInstalled(), /checksum/i);
    assertNothingInstalled(installer);
  }
});

test('downloads keep to the pinned hosts and to https', async (t) => {
  for (const bundleBaseUrl of ['http://example.com/releases', 'ftp://example.com', 'https://user:secret@github.com/x']) {
    assert.throws(() => makeInstaller(t, { bundleBaseUrl }).getBundleUrl(), /Refusing unsupported server bundle URL/);
  }
  assert.match(makeInstaller(t, {}).getBundleUrl(), /^https:\/\/github\.com\/mustafakbaser\/codehq\//);

  let reached = false;
  const elsewhere = await serve(t, (_request, response) => {
    reached = true;
    response.end();
  });
  const bundleBaseUrl = await serve(t, (_request, response) => {
    response.writeHead(302, { location: `${elsewhere}/bundle.tar.gz` }).end();
  });
  const installer = makeInstaller(t, { bundleBaseUrl });
  await assert.rejects(installer.ensureInstalled(), /Refusing unsupported server bundle URL/);
  assert.equal(reached, false);
  assertNothingInstalled(installer);
});

test('versions and release tags cannot leave their folder', () => {
  for (const name of ['../evil', '..', 'a/b', '']) {
    assert.throws(() => new ServerInstaller({ version: name }));
  }
  assert.throws(() => new ServerInstaller({ version: VERSION, bundleReleaseTag: '../../other' }), /release tag/);
});

test('downloads are bounded in size and time', async (t) => {
  const archive = makeArchive(t);
  const bundleBaseUrl = await serveRelease(t, archive);
  const small = makeInstaller(t, { bundleBaseUrl, limits: { archiveBytes: 10 } });
  await assert.rejects(small.ensureInstalled(), /too large/);
  assertNothingInstalled(small);

  const chunkedUrl = await serve(t, (_request, response) => {
    response.writeHead(200);
    response.write(archive.subarray(0, 64));
    response.end(archive.subarray(64));
  });
  const chunked = makeInstaller(t, { bundleBaseUrl: chunkedUrl, limits: { archiveBytes: 64 } });
  await assert.rejects(chunked.ensureInstalled(), /too large/);

  const stalledUrl = await serve(t, (_request, response) => {
    response.writeHead(200, { 'content-length': '1000' });
    response.write('x');
  });
  const stalled = makeInstaller(t, { bundleBaseUrl: stalledUrl, limits: { downloadMs: 200 } });
  await assert.rejects(stalled.ensureInstalled(), /too long/);
  assertNothingInstalled(stalled);

  const bomb = makeInstaller(t, { bundleBaseUrl, limits: { unpackedBytes: 100 } });
  await assert.rejects(bomb.ensureInstalled(), /unpacks to too much/);
  const many = makeInstaller(t, { bundleBaseUrl, limits: { entries: 1 } });
  await assert.rejects(many.ensureInstalled(), /too many entries/);
  assertNothingInstalled(many);
});

test('links in a bundle are refused', { skip: IS_WINDOWS }, async (t) => {
  const outside = makeTempDir(t);
  const cases = [
    (stage) => fs.symlinkSync(outside, path.join(stage, 'link')),
    (stage) => fs.symlinkSync('dist-server/server/index.js', path.join(stage, 'inner')),
    (stage) => fs.linkSync(path.join(stage, 'dist-server/server/index.js'), path.join(stage, 'hard')),
  ];
  for (const prepare of cases) {
    const installer = makeInstaller(t, { bundleBaseUrl: await serveRelease(t, makeArchive(t, prepare)) });
    await assert.rejects(installer.ensureInstalled(), /not a (plain )?file/);
    assertNothingInstalled(installer);
  }
  assert.deepEqual(fs.readdirSync(outside), []);
});
