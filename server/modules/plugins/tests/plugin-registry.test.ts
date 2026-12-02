import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

// The registry resolves ~/.claude-code-ui/plugins when it is imported, so HOME
// has to point at a fixture first; the developer's git configuration must not
// take part either.
const fixtureHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-registry-')));
Object.assign(process.env, {
  HOME: fixtureHome, USERPROFILE: fixtureHome,
  GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
});
process.on('exit', () => fs.rmSync(fixtureHome, { recursive: true, force: true }));

const { getPluginsDir, resolvePluginAssetPath, updatePluginFromGit } = await import('../plugin-registry.service.js');
const { buildPluginNpmEnv } = await import('../plugin-environment.service.js');
const { getPluginPort, startPluginServer, stopPluginServer } = await import('../plugin-process.service.js');
const { createPluginsRouter } = await import('../plugins.routes.js');

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function createPluginCheckout(name: string) {
  const source = path.join(fixtureHome, `${name}-source`);
  const commitSource = (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(source, file), content);
    git(source, 'add', '.');
    git(source, 'commit', '-q', '-m', 'change');
  };
  const manifest = (manifestName: string) => JSON.stringify({ name: manifestName, displayName: 'Demo', entry: 'index.js' });
  fs.mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  commitSource({ 'manifest.json': manifest(name), 'index.js': 'one' });
  const checkout = path.join(getPluginsDir(), name);
  git(fixtureHome, 'clone', '-q', source, checkout);
  return { checkout, commitSource, manifest };
}

test('the plugins directory is created for its owner only', { skip: process.platform === 'win32' }, () => {
  assert.equal(fs.statSync(getPluginsDir()).mode & 0o777, 0o700);
});

test('an update that renames a plugin is refused and undone', async () => {
  const { checkout, commitSource, manifest } = createPluginCheckout('renamed-demo');
  commitSource({ 'manifest.json': manifest('other-plugin'), 'index.js': 'two' });

  await assert.rejects(updatePluginFromGit('renamed-demo'), /renames the plugin to "other-plugin"/);

  assert.equal(JSON.parse(fs.readFileSync(path.join(checkout, 'manifest.json'), 'utf8')).name, 'renamed-demo');
  assert.equal(fs.readFileSync(path.join(checkout, 'index.js'), 'utf8'), 'one');
});

test('an update builds the plugin without the server\'s own environment', { timeout: 60_000, skip: process.platform === 'win32' }, async (t) => {
  const { checkout, commitSource } = createPluginCheckout('built-demo');
  // `npm` of this test only records what it was given.
  const bin = path.join(fixtureHome, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nenv > "npm-$1.env"\n', { mode: 0o755 });
  const saved = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    JWT_SECRET: 'server-secret', NPM_TOKEN: 'registry-token',
    'npm_config_//registry.example/:_authToken': 'registry-token',
    HTTPS_PROXY: 'http://proxy.example', npm_config_registry: 'https://registry.example',
  });
  commitSource({ 'package.json': JSON.stringify({ scripts: { build: 'true' } }) });

  await updatePluginFromGit('built-demo');

  const installEnv = fs.readFileSync(path.join(checkout, 'npm-install.env'), 'utf8');
  const buildEnv = fs.readFileSync(path.join(checkout, 'npm-run.env'), 'utf8');
  for (const env of [installEnv, buildEnv]) {
    assert.doesNotMatch(env, /server-secret/);
    assert.match(env, /^HTTPS_PROXY=/m);
    assert.match(env, /^npm_config_registry=/m);
    assert.match(env, /^HOME=/m);
  }
  assert.match(installEnv, /registry-token/);
  assert.doesNotMatch(buildEnv, /registry-token/);
  assert.equal(buildPluginNpmEnv('install').NODE_ENV, process.env.NODE_ENV);
});

test('dot paths of a plugin are not served', () => {
  createPluginCheckout('asset-demo');
  assert.ok(resolvePluginAssetPath('asset-demo', 'index.js'));
  assert.ok(resolvePluginAssetPath('asset-demo', './index.js'));
  for (const asset of ['.git/config', './.git/config', 'x/../.git/HEAD', '../asset-demo/.git/config']) {
    assert.equal(resolvePluginAssetPath('asset-demo', asset), null, asset);
  }
});

test('a plugin server that is still starting can be stopped', { timeout: 20_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(fixtureHome, 'starting-'));
  fs.writeFileSync(path.join(directory, 'server.js'), 'setTimeout(() => console.log(JSON.stringify({ ready: true, port: 1 })), 1500);\nsetInterval(() => {}, 1000);\n');

  const started = startPluginServer('starting-demo', directory, 'server.js');
  const outcome = assert.rejects(started, /before reporting ready/);
  await stopPluginServer('starting-demo');

  await outcome;
  assert.equal(getPluginPort('starting-demo'), null);
});

test('the sign-in token is not passed on to a plugin server', async () => {
  const received: string[] = [];
  const plugin = http.createServer((request, response) => {
    received.push(request.url ?? '');
    response.end('{}');
  }).listen(0, '127.0.0.1');
  await once(plugin, 'listening');
  const app = express();
  app.use('/', createPluginsRouter({
    prepareRpc: async () => ({ port: (plugin.address() as AddressInfo).port, secrets: {} }),
  } as unknown as Parameters<typeof createPluginsRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/demo/rpc/call`;
  try {
    for (const query of ['?token=jwt', '?a=1&token=jwt&b=%20x', '?%74oken=jwt&a=1', '?token[0]=jwt&tokens=2', '']) {
      await (await fetch(`${base}${query}`)).text();
    }
  } finally {
    server.close();
    plugin.close();
  }
  assert.deepEqual(received, ['/call', '/call?a=1&b=%20x', '/call?a=1', '/call?tokens=2', '/call']);
});
