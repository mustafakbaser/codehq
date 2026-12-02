// @ts-nocheck -- the registry's dynamic manifest schema is narrowed by Plugins service adapters.
import fs from 'fs';
import path from 'path';
import os from 'os';

import { spawn } from 'cross-spawn';

import { createGitRunner, resolveGitExecutable } from '@/modules/git/index.js';
import { resolveExecutable } from '@/shared/utils.js';

import { buildPluginNpmEnv } from './plugin-environment.service.js';
import {
  createPluginGitError, createPluginGitSpawnError, getPluginGitSpawnOptions, stopPluginGitOnServerExit,
} from './plugin-git.service.js';

const runGit = createGitRunner(spawn);

const PLUGINS_DIR = path.join(os.homedir(), '.claude-code-ui', 'plugins');
const PLUGINS_CONFIG_PATH = path.join(os.homedir(), '.claude-code-ui', 'plugins.json');

const REQUIRED_MANIFEST_FIELDS = ['name', 'displayName', 'entry'];

/** Strip embedded credentials from a repo URL before exposing it to the client. */
function sanitizeRepoUrl(raw) {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    // Not a parseable URL (e.g. SSH shorthand) — strip user:pass@ segment
    return raw.replace(/\/\/[^/]*@/, '//');
  }
}
const ALLOWED_TYPES = ['react', 'module'];
const ALLOWED_SLOTS = ['tab'];

export function getPluginsDir() {
  if (!fs.existsSync(PLUGINS_DIR)) {
    // Checkouts can hold a clone URL with credentials.
    fs.mkdirSync(PLUGINS_DIR, { recursive: true, mode: 0o700 });
  }
  return PLUGINS_DIR;
}

export function getPluginsConfig() {
  try {
    if (fs.existsSync(PLUGINS_CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(PLUGINS_CONFIG_PATH, 'utf-8'));
    }
  } catch {
    // Corrupted config, start fresh
  }
  return {};
}

export function savePluginsConfig(config) {
  const dir = path.dirname(PLUGINS_CONFIG_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(PLUGINS_CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, error: 'Manifest must be a JSON object' };
  }

  for (const field of REQUIRED_MANIFEST_FIELDS) {
    if (!manifest[field] || typeof manifest[field] !== 'string') {
      return { valid: false, error: `Missing or invalid required field: ${field}` };
    }
  }

  // Sanitize name — only allow alphanumeric, hyphens, underscores
  if (!/^[a-zA-Z0-9_-]+$/.test(manifest.name)) {
    return { valid: false, error: 'Plugin name must only contain letters, numbers, hyphens, and underscores' };
  }

  if (manifest.type && !ALLOWED_TYPES.includes(manifest.type)) {
    return { valid: false, error: `Invalid plugin type: ${manifest.type}. Must be one of: ${ALLOWED_TYPES.join(', ')}` };
  }

  if (manifest.slot && !ALLOWED_SLOTS.includes(manifest.slot)) {
    return { valid: false, error: `Invalid plugin slot: ${manifest.slot}. Must be one of: ${ALLOWED_SLOTS.join(', ')}` };
  }

  // Validate entry is a relative path without traversal
  if (manifest.entry.includes('..') || path.isAbsolute(manifest.entry)) {
    return { valid: false, error: 'Entry must be a relative path without ".."' };
  }

  if (manifest.server !== undefined && manifest.server !== null) {
    if (typeof manifest.server !== 'string' || manifest.server.includes('..') || path.isAbsolute(manifest.server)) {
      return { valid: false, error: 'Server entry must be a relative path string without ".."' };
    }
  }

  if (manifest.toolRenderers !== undefined) {
    // Tool names (e.g. `mcp__myserver__do_thing`) or prefixes ending in `*` that the plugin's
    // frontend module renders in chat through its `renderTool` export.
    if (!Array.isArray(manifest.toolRenderers) || manifest.toolRenderers.length > 50
      || !manifest.toolRenderers.every(p => typeof p === 'string' && /^[A-Za-z0-9_.-]+\*?$/.test(p))) {
      return { valid: false, error: 'toolRenderers must be an array of tool names or prefixes ending in "*"' };
    }
  }

  if (manifest.permissions !== undefined) {
    if (!Array.isArray(manifest.permissions) || !manifest.permissions.every(p => typeof p === 'string')) {
      return { valid: false, error: 'Permissions must be an array of strings' };
    }
  }

  return { valid: true };
}

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const BUILD_TIMEOUT_MS = 60_000;

/** Ends npm and everything it started. */
function killProcessTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

/** Runs one npm command in a plugin's directory with the minimal environment; rejects when it fails or takes too long. */
function runPluginNpm(dir, args, step, timeoutMs) {
  return new Promise((resolve, reject) => {
    const label = `npm ${args[0] === 'run' ? args.slice(0, 2).join(' ') : args[0]}`;
    const npm = resolveExecutable('npm', { excludeDirectory: dir });
    if (!npm && process.platform === 'win32') {
      return reject(new Error(`Failed to start ${label}: npm was not found on PATH`));
    }
    const npmProcess = spawn(npm ?? 'npm', args, {
      cwd: dir,
      env: buildPluginNpmEnv(step),
      stdio: ['ignore', 'ignore', 'pipe'],
      // A group of its own, so a timeout can end what the script started too.
      detached: process.platform !== 'win32',
    });
    stopPluginGitOnServerExit(npmProcess);

    let stderr = '';
    let settled = false;
    const settle = (finish) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
    };
    const timer = setTimeout(() => settle(() => {
      killProcessTree(npmProcess);
      reject(new Error(`${label} timed out`));
    }), timeoutMs);

    // Only the end is shown.
    npmProcess.stderr.on('data', (data) => { stderr = (stderr + data.toString()).slice(-16_000); });
    npmProcess.on('error', (err) => settle(() => reject(new Error(`Failed to start ${label}: ${err.message}`))));
    npmProcess.on('close', (code) => settle(() => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed (exit code ${code}): ${stderr.trim()}`));
    }));
  });
}

/**
 * Installs a plugin's dependencies and runs its build script, if it has them.
 * --ignore-scripts skips the install hooks of the plugin and its dependencies.
 * It does not keep plugin code from running: the build script is the plugin's
 * own, and so is the server started later.
 */
async function installAndBuildPlugin(dir) {
  const packageJsonPath = path.join(dir, 'package.json');
  if (!fs.existsSync(packageJsonPath)) return;

  await runPluginNpm(dir, ['install', '--ignore-scripts'], 'install', INSTALL_TIMEOUT_MS);

  let hasBuildScript = false;
  try {
    hasBuildScript = Boolean(JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')).scripts?.build);
  } catch {
    // Unreadable package.json — skip build
  }
  if (hasBuildScript) {
    await runPluginNpm(dir, ['run', 'build'], 'build', BUILD_TIMEOUT_MS);
  }
}

export function scanPlugins() {
  const pluginsDir = getPluginsDir();
  const config = getPluginsConfig();
  const plugins = [];

  let entries;
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return plugins;
  }

  const seenNames = new Set();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // Skip transient temp directories from in-progress installs
    if (entry.name.startsWith('.tmp-')) continue;

    const manifestPath = path.join(pluginsDir, entry.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;

    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      const validation = validateManifest(manifest);
      if (!validation.valid) {
        console.warn(`[Plugins] Skipping ${entry.name}: ${validation.error}`);
        continue;
      }

      // Skip duplicate manifest names
      if (seenNames.has(manifest.name)) {
        console.warn(`[Plugins] Skipping ${entry.name}: duplicate plugin name "${manifest.name}"`);
        continue;
      }
      seenNames.add(manifest.name);

      // Try to read git remote URL
      let repoUrl = null;
      try {
        const gitConfigPath = path.join(pluginsDir, entry.name, '.git', 'config');
        if (fs.existsSync(gitConfigPath)) {
          const gitConfig = fs.readFileSync(gitConfigPath, 'utf-8');
          const match = gitConfig.match(/url\s*=\s*(.+)/);
          if (match) {
            repoUrl = match[1].trim().replace(/\.git$/, '');
            // Convert SSH URLs to HTTPS
            if (repoUrl.startsWith('git@')) {
              repoUrl = repoUrl.replace(/^git@([^:]+):/, 'https://$1/');
            }
            // Strip embedded credentials (e.g. https://user:pass@host/...)
            repoUrl = sanitizeRepoUrl(repoUrl);
          }
        }
      } catch { /* ignore */ }

      plugins.push({
        name: manifest.name,
        displayName: manifest.displayName,
        version: manifest.version || '0.0.0',
        description: manifest.description || '',
        author: manifest.author || '',
        icon: manifest.icon || 'Puzzle',
        type: manifest.type || 'module',
        slot: manifest.slot || 'tab',
        entry: manifest.entry,
        server: manifest.server || null,
        permissions: manifest.permissions || [],
        toolRenderers: manifest.toolRenderers || [],
        enabled: config[manifest.name]?.enabled !== false, // enabled by default
        dirName: entry.name,
        repoUrl,
      });
    } catch (err) {
      console.warn(`[Plugins] Failed to read manifest for ${entry.name}:`, err.message);
    }
  }

  return plugins;
}

export function getPluginDir(name) {
  const plugins = scanPlugins();
  const plugin = plugins.find(p => p.name === name);
  if (!plugin) return null;
  return path.join(getPluginsDir(), plugin.dirName);
}

export function resolvePluginAssetPath(name, assetPath) {
  const pluginDir = getPluginDir(name);
  if (!pluginDir) return null;

  const resolved = path.resolve(pluginDir, assetPath);
  // Dot files are not part of what a plugin serves; .git/config can hold a clone credential.
  const isDotPath = (root, target) => path.relative(root, target).split(path.sep).some((part) => part.startsWith('.'));
  if (isDotPath(pluginDir, resolved)) return null;

  // Prevent path traversal — canonicalize via realpath to defeat symlink bypasses
  if (!fs.existsSync(resolved)) return null;

  const realResolved = fs.realpathSync(resolved);
  const realPluginDir = fs.realpathSync(pluginDir);
  if (!realResolved.startsWith(realPluginDir + path.sep) && realResolved !== realPluginDir) {
    return null;
  }
  if (isDotPath(realPluginDir, realResolved)) return null;

  return realResolved;
}

export function installPluginFromGit(url) {
  return new Promise((resolve, reject) => {
    if (typeof url !== 'string' || !url.trim()) {
      return reject(new Error('Invalid URL: must be a non-empty string'));
    }
    if (url.startsWith('-')) {
      return reject(new Error('Invalid URL: must not start with "-"'));
    }

    // Extract repo name from URL for directory name
    const urlClean = url.replace(/\.git$/, '').replace(/\/$/, '');
    const repoName = urlClean.split('/').pop();

    if (!repoName || !/^[a-zA-Z0-9_.-]+$/.test(repoName)) {
      return reject(new Error('Could not determine a valid directory name from the URL'));
    }

    const pluginsDir = getPluginsDir();
    const targetDir = path.resolve(pluginsDir, repoName);

    // Ensure the resolved target directory stays within the plugins directory
    if (!targetDir.startsWith(pluginsDir + path.sep)) {
      return reject(new Error('Invalid plugin directory path'));
    }

    if (fs.existsSync(targetDir)) {
      return reject(new Error(`Plugin directory "${repoName}" already exists`));
    }

    let git;
    try {
      git = resolveGitExecutable();
    } catch (err) {
      return reject(createPluginGitSpawnError('install', err));
    }

    // Clone into a temp directory so scanPlugins() never sees a partially-installed plugin
    const tempDir = fs.mkdtempSync(path.join(pluginsDir, `.tmp-${repoName}-`));

    const cleanupTemp = () => {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    };

    const finalize = (manifest) => {
      try {
        fs.renameSync(tempDir, targetDir);
      } catch (err) {
        cleanupTemp();
        return reject(new Error(`Failed to move plugin into place: ${err.message}`));
      }
      resolve(manifest);
    };

    const gitProcess = spawn(git, ['clone', '--depth', '1', '--', url, tempDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...getPluginGitSpawnOptions(),
    });
    stopPluginGitOnServerExit(gitProcess);

    let stderr = '';
    // Node still emits 'close' after a failed spawn; the 'error' handler has answered by then.
    let gitDidNotStart = false;
    gitProcess.stderr.on('data', (data) => { stderr += data.toString(); });

    gitProcess.on('close', (code) => {
      if (gitDidNotStart) return;
      if (code !== 0) {
        cleanupTemp();
        const error = createPluginGitError('install', code, stderr);
        console.error(`[Plugins] git clone failed (exit code ${code}, ${error.code}):\n${error.details.gitOutput}`);
        return reject(error);
      }

      // Validate manifest exists
      const manifestPath = path.join(tempDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) {
        cleanupTemp();
        return reject(new Error('Cloned repository does not contain a manifest.json'));
      }

      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      } catch {
        cleanupTemp();
        return reject(new Error('manifest.json is not valid JSON'));
      }

      const validation = validateManifest(manifest);
      if (!validation.valid) {
        cleanupTemp();
        return reject(new Error(`Invalid manifest: ${validation.error}`));
      }

      // Reject if another installed plugin already uses this name
      const existing = scanPlugins().find(p => p.name === manifest.name);
      if (existing) {
        cleanupTemp();
        return reject(new Error(`A plugin named "${manifest.name}" is already installed (in "${existing.dirName}")`));
      }

      installAndBuildPlugin(tempDir).then(() => finalize(manifest), (err) => {
        cleanupTemp();
        reject(err);
      });
    });

    gitProcess.on('error', (err) => {
      gitDidNotStart = true;
      cleanupTemp();
      console.error('[Plugins] Failed to spawn git clone:', err.message);
      reject(createPluginGitSpawnError('install', err));
    });
  });
}

/**
 * The manifest of a plugin after a pull. It must keep its name: settings, the
 * enabled flag and secrets are stored by name, so a renamed plugin would take
 * over those of another one.
 */
function readUpdatedManifest(pluginDir, name) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf-8'));
  } catch {
    throw new Error('manifest.json is not valid JSON after update');
  }

  const validation = validateManifest(manifest);
  if (!validation.valid) {
    throw new Error(`Invalid manifest after update: ${validation.error}`);
  }
  if (manifest.name !== name) {
    throw new Error(`The update renames the plugin to "${manifest.name}" and was not applied. Uninstall "${name}" and install the plugin again.`);
  }
  return manifest;
}

function pullPlugin(pluginDir) {
  return new Promise((resolve, reject) => {
    let git;
    try {
      git = resolveGitExecutable();
    } catch (err) {
      return reject(createPluginGitSpawnError('update', err));
    }

    // Only fast-forward to avoid silent divergence
    const gitProcess = spawn(git, ['pull', '--ff-only', '--'], {
      cwd: pluginDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...getPluginGitSpawnOptions(),
    });
    stopPluginGitOnServerExit(gitProcess);

    let stderr = '';
    // Node still emits 'close' after a failed spawn; the 'error' handler has answered by then.
    let gitDidNotStart = false;
    gitProcess.stderr.on('data', (data) => { stderr += data.toString(); });

    gitProcess.on('close', (code) => {
      if (gitDidNotStart) return;
      if (code !== 0) {
        const error = createPluginGitError('update', code, stderr);
        console.error(`[Plugins] git pull failed (exit code ${code}, ${error.code}):\n${error.details.gitOutput}`);
        return reject(error);
      }
      resolve();
    });

    gitProcess.on('error', (err) => {
      gitDidNotStart = true;
      console.error('[Plugins] Failed to spawn git pull:', err.message);
      reject(createPluginGitSpawnError('update', err));
    });
  });
}

export async function updatePluginFromGit(name) {
  const pluginDir = getPluginDir(name);
  if (!pluginDir) {
    throw new Error(`Plugin "${name}" not found`);
  }

  const previousCommit = await runGit(['rev-parse', 'HEAD'], { cwd: pluginDir })
    .then(({ stdout }) => stdout.trim(), () => null);
  await pullPlugin(pluginDir);

  let manifest;
  try {
    manifest = readUpdatedManifest(pluginDir, name);
  } catch (err) {
    // The pulled version must not stay on disk, where the next scan would load
    // it. --keep leaves local changes alone.
    if (previousCommit) {
      await runGit(['reset', '--keep', previousCommit], { cwd: pluginDir, mode: 'user' }).catch((resetError) => {
        console.error(`[Plugins] Could not undo the update of "${name}":`, resetError.message);
      });
    }
    throw err;
  }

  await installAndBuildPlugin(pluginDir);
  return manifest;
}

export async function uninstallPlugin(name) {
  const pluginDir = getPluginDir(name);
  if (!pluginDir) {
    throw new Error(`Plugin "${name}" not found`);
  }

  // On Windows, file handles may be released slightly after process exit.
  // Retry a few times with a short delay before giving up.
  const MAX_RETRIES = 5;
  const RETRY_DELAY_MS = 500;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      fs.rmSync(pluginDir, { recursive: true, force: true });
      break;
    } catch (err) {
      if (err.code === 'EBUSY' && attempt < MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      } else {
        throw err;
      }
    }
  }

  // Remove from config
  const config = getPluginsConfig();
  delete config[name];
  savePluginsConfig(config);
}
