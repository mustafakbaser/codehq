import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

/**
 * Installs the versioned local server runtime used by CloudCLI Desktop.
 *
 * Server bundles are cached under:
 *   ~/.cloudcli/server/<version>/dist-server/server/index.js
 *
 * A packaged app carries the digest of the bundle that was built with it, so a
 * release asset replaced later is refused. Without one, as in development, the
 * checksum published next to the bundle only detects damage.
 */

const DEFAULT_INSTALL_ROOT = path.join(os.homedir(), '.cloudcli', 'server');
const DEFAULT_BUNDLE_BASE_URL = 'https://github.com/mustafakbaser/codehq/releases/download';
const LOCAL_DOWNLOAD_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// Where GitHub sends a release download. The download host itself is always allowed.
const REDIRECT_HOSTS = {
  'github.com': ['objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
};
const MAX_REDIRECTS = 5;
const SAFE_NAME = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_LIMITS = {
  archiveBytes: 1024 * 1024 * 1024,
  unpackedBytes: 4 * 1024 * 1024 * 1024,
  entries: 500_000,
  checksumBytes: 4096,
  idleMs: 30_000,
  downloadMs: 20 * 60 * 1000,
};

function mapArch(arch = process.arch) {
  return arch === 'arm64' ? 'arm64' : 'x64';
}

function mapPlatform(platform = process.platform) {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'win';
  return 'linux';
}

/** The system's own tar: Windows would otherwise look in the working directory first. */
function getTarCommand() {
  return process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
}

function checkSafeName(value, label) {
  if (!SAFE_NAME.test(value)) {
    throw new Error(`Refusing unsupported ${label}: ${value}`);
  }
  return value;
}

function limitBytes(maxBytes, message, onChunk) {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        callback(new Error(message));
        return;
      }
      onChunk?.(total);
      callback(null, chunk);
    },
  });
}

function assertSafeEntryName(entry) {
  const normalized = entry.replace(/\\/g, '/');
  if (
    path.posix.isAbsolute(normalized)
    || /^[a-zA-Z]:/.test(normalized)
    || normalized.split('/').includes('..')
  ) {
    throw new Error(`Refusing unsafe archive entry: ${entry}`);
  }
}

export class ServerInstaller {
  constructor({
    version,
    platform = process.platform,
    arch = process.arch,
    installRoot = process.env.CLOUDCLI_SERVER_DIR || DEFAULT_INSTALL_ROOT,
    bundleBaseUrl = process.env.CLOUDCLI_SERVER_BUNDLE_URL || DEFAULT_BUNDLE_BASE_URL,
    bundleReleaseTag = process.env.CLOUDCLI_SERVER_BUNDLE_RELEASE_TAG || '',
    bundleDigests = null,
    limits = {},
    onLog,
  } = {}) {
    if (!version) throw new Error('ServerInstaller requires the app version');
    // Both become path segments, of the install folder and of the URL.
    this.version = checkSafeName(version, 'app version');
    this.bundleReleaseTag = checkSafeName(bundleReleaseTag || `v${version}`, 'release tag');
    this.platform = mapPlatform(platform);
    this.arch = mapArch(arch);
    this.installRoot = installRoot;
    this.bundleBaseUrl = bundleBaseUrl.replace(/\/+$/, '');
    this.bundleDigests = bundleDigests;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.onLog = typeof onLog === 'function' ? onLog : () => {};

    const base = new URL(this.bundleBaseUrl);
    this.allowHttp = base.protocol === 'http:' && LOCAL_DOWNLOAD_HOSTS.has(base.hostname);
    this.allowedHosts = new Set([base.host, ...(REDIRECT_HOSTS[base.host] || [])]);
  }

  /** Directory the current version's server is (or will be) installed in. */
  getVersionDir() {
    return path.join(this.installRoot, this.version);
  }

  /** Absolute path to the server entry once installed. */
  getServerEntry() {
    return path.join(this.getVersionDir(), 'dist-server', 'server', 'index.js');
  }

  getBundleName() {
    return `cloudcli-local-server-${this.version}-${this.platform}-${this.arch}.tar.gz`;
  }

  getBundleUrl() {
    const url = `${this.bundleBaseUrl}/${this.bundleReleaseTag}/${this.getBundleName()}`;
    return this.#checkDownloadUrl(url).toString();
  }

  log(line) {
    this.onLog(String(line));
  }

  /** The digest this app was built with, or null when it carries none at all. */
  #getPinnedDigest() {
    if (!this.bundleDigests) return null;
    const digest = this.bundleDigests[`${this.platform}-${this.arch}`];
    if (typeof digest !== 'string' || !SHA256_PATTERN.test(digest)) {
      throw new Error(`This app has no server bundle for ${this.platform}-${this.arch}`);
    }
    return digest;
  }

  async isInstalled() {
    try {
      const marker = JSON.parse(
        await fs.readFile(path.join(this.getVersionDir(), '.installed.json'), 'utf8'),
      );
      // Builds of one version can differ, so the release it came from counts too.
      if (marker.version !== this.version || marker.releaseTag !== this.bundleReleaseTag) return false;
      const pinned = this.#getPinnedDigest();
      if (pinned && marker.sha256 !== pinned) return false;
      await fs.access(this.getServerEntry());
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Ensures the server for this version is installed, downloading + extracting
   * it if needed. Returns the resolved server entry path.
   */
  async ensureInstalled() {
    if (await this.isInstalled()) {
      this.log(`Local server ${this.version} already installed.`);
      return this.getServerEntry();
    }

    const versionDir = this.getVersionDir();
    await fs.mkdir(this.installRoot, { recursive: true, mode: 0o700 });
    const tmpDir = await fs.mkdtemp(path.join(this.installRoot, '.tmp-'));
    const archivePath = path.join(tmpDir, this.getBundleName());
    const stageDir = path.join(tmpDir, 'bundle');

    try {
      const url = this.getBundleUrl();
      this.log(`Downloading local server bundle…`);
      this.log(url);
      await this.#downloadArchive(url, archivePath);
      const digest = await this.#verifyChecksum(url, archivePath);

      this.log('Extracting local server…');
      await this.#checkUnpackedSize(archivePath);
      await this.#validateArchive(archivePath);
      await fs.mkdir(stageDir);
      await this.#extract(archivePath, stageDir);
      await this.#assertPlainTree(stageDir);
      await fs.access(path.join(stageDir, 'dist-server', 'server', 'index.js'));
      await fs.writeFile(
        path.join(stageDir, '.installed.json'),
        JSON.stringify({
          version: this.version,
          releaseTag: this.bundleReleaseTag,
          sha256: digest,
          installedAt: new Date().toISOString(),
        }, null, 2),
        'utf8',
      );

      await fs.rm(versionDir, { recursive: true, force: true });
      await fs.rename(stageDir, versionDir);
      this.log(`Local server ${this.version} installed.`);
      return this.getServerEntry();
    } catch (error) {
      throw new Error(`Failed to install local server: ${error.message}`);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  #checkDownloadUrl(value) {
    const url = new URL(value);
    const protocolAllowed = url.protocol === 'https:' || (this.allowHttp && url.protocol === 'http:');
    if (!protocolAllowed || !this.allowedHosts.has(url.host) || url.username || url.password) {
      throw new Error(`Refusing unsupported server bundle URL: ${url.origin}${url.pathname}`);
    }
    return url;
  }

  /** Opens a download and follows redirects, checking every address on the way. */
  async #request(value, signal) {
    let url = this.#checkDownloadUrl(value);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await new Promise((resolve, reject) => {
        const request = (url.protocol === 'http:' ? http : https).get(url, { signal }, resolve);
        request.setTimeout(this.limits.idleMs, () => request.destroy(new Error('Download timed out')));
        request.on('error', reject);
      });

      const { statusCode, headers } = response;
      if (statusCode === 200) return response;
      response.destroy();
      if (statusCode < 300 || statusCode >= 400 || !headers.location) {
        throw new Error(`Download failed with HTTP ${statusCode}`);
      }
      url = this.#checkDownloadUrl(new URL(headers.location, url));
    }
    throw new Error('Too many redirects');
  }

  async #withDeadline(run) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.limits.downloadMs);
    try {
      return await run(controller.signal);
    } catch (error) {
      throw controller.signal.aborted ? new Error('Download took too long') : error;
    } finally {
      clearTimeout(timer);
    }
  }

  #downloadArchive(url, destPath) {
    return this.#withDeadline(async (signal) => {
      const response = await this.#request(url, signal);
      const total = Number(response.headers['content-length']) || 0;
      if (total > this.limits.archiveBytes) {
        response.destroy();
        throw new Error('Server bundle is too large');
      }

      let received = 0;
      let lastPct = -1;
      const counter = limitBytes(this.limits.archiveBytes, 'Server bundle is too large', (bytes) => {
        received = bytes;
        const pct = total ? Math.floor((bytes / total) * 100) : 0;
        if (pct !== lastPct && pct % 10 === 0) {
          lastPct = pct;
          if (total) this.log(`Downloading… ${pct}%`);
        }
      });
      await pipeline(response, counter, createWriteStream(destPath, { flags: 'wx', mode: 0o600 }), { signal });
      if (total && received !== total) {
        throw new Error('Server bundle download is incomplete');
      }
    });
  }

  async #verifyChecksum(url, archivePath) {
    let expected = this.#getPinnedDigest();
    const isPinned = Boolean(expected);
    if (!expected) {
      try {
        expected = (await this.#fetchText(`${url}.sha256`)).trim().split(/\s+/)[0].toLowerCase();
      } catch (error) {
        throw new Error(`Could not verify server bundle checksum: ${error.message}`);
      }
      if (!SHA256_PATTERN.test(expected)) {
        throw new Error('Could not verify server bundle checksum: the published checksum is malformed');
      }
    }

    const hash = crypto.createHash('sha256');
    await pipeline(createReadStream(archivePath), hash);
    const actual = hash.digest('hex');
    if (expected !== actual) {
      throw new Error('Checksum mismatch — refusing to install');
    }
    this.log(isPinned ? 'Checksum of this app build verified.' : 'Checksum verified.');
    return actual;
  }

  #fetchText(url) {
    return this.#withDeadline(async (signal) => {
      const response = await this.#request(url, signal);
      const chunks = [];
      let total = 0;
      for await (const chunk of response) {
        total += chunk.length;
        if (total > this.limits.checksumBytes) throw new Error('Response is too large');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    });
  }

  async #checkUnpackedSize(archivePath) {
    const counter = limitBytes(this.limits.unpackedBytes, 'Server bundle unpacks to too much data');
    counter.resume();
    await pipeline(createReadStream(archivePath), createGunzip(), counter);
  }

  /** Runs tar and hands over its output line by line. */
  #runTar(args, onLine) {
    return new Promise((resolve, reject) => {
      const child = spawn(getTarCommand(), args, {
        stdio: ['ignore', onLine ? 'pipe' : 'ignore', 'pipe'],
        windowsHide: true,
      });
      let stderr = '';
      let failure = null;
      child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4096); });
      if (onLine) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          if (failure || !line) return;
          try {
            onLine(line);
          } catch (error) {
            failure = error;
            child.kill();
          }
        });
      }
      child.once('error', reject);
      child.once('close', (code) => {
        if (failure) reject(failure);
        else if (code === 0) resolve();
        else reject(new Error(`tar exited with code ${code}: ${stderr.trim()}`));
      });
    });
  }

  async #validateArchive(archivePath) {
    let entries = 0;
    await this.#runTar(['-tzf', archivePath], (entry) => {
      entries += 1;
      if (entries > this.limits.entries) throw new Error('Server bundle has too many entries');
      assertSafeEntryName(entry);
    });
    // The first character of a verbose listing is the entry's type, except that
    // some versions of tar mark a hard link only by its target.
    await this.#runTar(['-tvzf', archivePath], (line) => {
      if ((line[0] !== '-' && line[0] !== 'd') || line.includes(' link to ')) {
        throw new Error(`Refusing archive entry that is not a file or directory: ${line.slice(0, 200)}`);
      }
    });
  }

  #extract(archivePath, destDir) {
    return this.#runTar(['--no-same-owner', '--no-same-permissions', '-xzf', archivePath, '-C', destDir]);
  }

  /** Checks what was really written, independent of how the listing was read. */
  async #assertPlainTree(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await this.#assertPlainTree(entryPath);
        continue;
      }
      if (!entry.isFile() || (await fs.lstat(entryPath)).nlink !== 1) {
        throw new Error(`Refusing archive entry that is not a plain file: ${entry.name}`);
      }
    }
  }
}
