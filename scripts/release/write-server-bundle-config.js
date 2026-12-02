#!/usr/bin/env node
// Records which server bundle a desktop build installs. The config is packaged
// into the app, so it has to be written after the bundle and before the app, and
// then a bundle replaced in the release later is refused.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bundleDir = path.join(rootDir, 'release', 'local-server');

const releaseTag = process.argv[2] || '';
if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(releaseTag)) {
  console.error('Usage: write-server-bundle-config.js <release tag>');
  process.exit(64);
}

const { version } = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));
const prefix = `cloudcli-local-server-${version}-`;
const suffix = '.tar.gz';

const bundles = {};
for (const name of await fs.readdir(bundleDir)) {
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
  const content = await fs.readFile(path.join(bundleDir, name));
  bundles[name.slice(prefix.length, -suffix.length)] = crypto.createHash('sha256').update(content).digest('hex');
}
if (!Object.keys(bundles).length) {
  console.error(`No server bundle of version ${version} in ${path.relative(rootDir, bundleDir)}. Build it first.`);
  process.exit(1);
}

await fs.writeFile(
  path.join(rootDir, 'electron', 'server-bundle-config.json'),
  `${JSON.stringify({ releaseTag, bundles }, null, 2)}\n`,
  'utf8',
);
console.log(`Pinned ${Object.keys(bundles).join(', ')} of ${releaseTag}`);
