// @ts-nocheck -- subprocess records are narrowed at the Plugins composition boundary.
import path from 'path';

// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution.
import spawn from 'cross-spawn';

import { buildPluginEnv } from './plugin-environment.service.js';
import { scanPlugins, getPluginsConfig, getPluginDir } from './plugin-registry.service.js';

// Map<pluginName, { process, port }>
const runningPlugins = new Map();
// Map<pluginName, { process, promise: Promise<port> }> — in-flight start operations
const startingPlugins = new Map();
// Processes told to stop before they reported ready
const stoppingProcesses = new WeakSet();

/**
 * Start a plugin's server subprocess.
 * The plugin's server entry must print a JSON line with { ready: true, port: <number> }
 * to stdout within 10 seconds.
 */
export function startPluginServer(name, pluginDir, serverEntry) {
  if (runningPlugins.has(name)) {
    return Promise.resolve(runningPlugins.get(name).port);
  }

  // Coalesce concurrent starts for the same plugin
  if (startingPlugins.has(name)) {
    return startingPlugins.get(name).promise;
  }

  const pluginProcess = spawn('node', [path.join(pluginDir, serverEntry)], {
    cwd: pluginDir,
    env: buildPluginEnv(name),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const startPromise = new Promise((resolve, reject) => {

    let resolved = false;
    let stdout = '';

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        pluginProcess.kill();
        reject(new Error('Plugin server did not report ready within 10 seconds'));
      }
    }, 10000);

    pluginProcess.stdout.on('data', (data) => {
      // A server that is being stopped must not be announced as running.
      if (resolved || stoppingProcesses.has(pluginProcess)) return;
      stdout += data.toString();

      // Look for the JSON ready line
      const lines = stdout.split('\n');
      for (const line of lines) {
        try {
          const msg = JSON.parse(line.trim());
          if (msg.ready && typeof msg.port === 'number') {
            clearTimeout(timeout);
            resolved = true;
            runningPlugins.set(name, { process: pluginProcess, port: msg.port });

            pluginProcess.on('exit', () => {
              runningPlugins.delete(name);
            });

            console.log(`[Plugins] Server started for "${name}" on port ${msg.port}`);
            resolve(msg.port);
          }
        } catch {
          // Not JSON yet, keep buffering
        }
      }
    });

    pluginProcess.stderr.on('data', (data) => {
      console.warn(`[Plugin:${name}] ${data.toString().trim()}`);
    });

    pluginProcess.on('error', (err) => {
      clearTimeout(timeout);
      if (!resolved) {
        resolved = true;
        reject(new Error(`Failed to start plugin server: ${err.message}`));
      }
    });

    pluginProcess.on('exit', (code) => {
      clearTimeout(timeout);
      runningPlugins.delete(name);
      if (!resolved) {
        resolved = true;
        reject(new Error(`Plugin server exited with code ${code} before reporting ready`));
      }
    });
  }).finally(() => {
    startingPlugins.delete(name);
  });

  startingPlugins.set(name, { process: pluginProcess, promise: startPromise });
  return startPromise;
}

/**
 * Stop a plugin's server subprocess, also one that has not reported ready yet.
 * Returns a Promise that resolves when the process has fully exited.
 */
export function stopPluginServer(name) {
  const entry = runningPlugins.get(name) ?? startingPlugins.get(name);
  if (!entry) return Promise.resolve();
  const pluginProcess = entry.process;
  stoppingProcesses.add(pluginProcess);

  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(forceKillTimer);
      if (runningPlugins.get(name)?.process === pluginProcess) {
        runningPlugins.delete(name);
      }
      // The start of a server that was not ready ends with the process.
      Promise.resolve(entry.promise).catch(() => undefined).then(() => resolve());
    };

    // Force kill after 5 seconds if still running
    const forceKillTimer = setTimeout(() => {
      pluginProcess.kill('SIGKILL');
      finish();
    }, 5000);

    // A process that could not be started emits 'error' and never 'exit'.
    pluginProcess.once('exit', finish);
    pluginProcess.once('error', finish);
    pluginProcess.kill('SIGTERM');

    console.log(`[Plugins] Server stopped for "${name}"`);
  });
}

/**
 * Get the port a running plugin server is listening on.
 */
export function getPluginPort(name) {
  return runningPlugins.get(name)?.port ?? null;
}

/**
 * Check if a plugin's server is running.
 */
export function isPluginRunning(name) {
  return runningPlugins.has(name);
}

/**
 * Stop all running plugin servers (called on host shutdown).
 */
export function stopAllPlugins() {
  const names = new Set([...runningPlugins.keys(), ...startingPlugins.keys()]);
  return Promise.all([...names].map((name) => stopPluginServer(name)));
}

/**
 * Start servers for all enabled plugins that have a server entry.
 * Called once on host server boot.
 */
export async function startEnabledPluginServers() {
  const plugins = scanPlugins();

  for (const plugin of plugins) {
    if (!plugin.server) continue;
    // Read again for each plugin: one can be disabled while an earlier one starts.
    if (getPluginsConfig()[plugin.name]?.enabled === false) continue;

    const pluginDir = getPluginDir(plugin.name);
    if (!pluginDir) continue;

    try {
      await startPluginServer(plugin.name, pluginDir, plugin.server);
    } catch (err) {
      console.error(`[Plugins] Failed to start server for "${plugin.name}":`, err.message);
    }
  }
}
