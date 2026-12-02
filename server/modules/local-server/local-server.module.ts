import os from 'node:os';
import path from 'node:path';

import type { Router } from 'express';

import { createHealthRouter } from './local-server.routes.js';
import { createLocalServerIdentityService } from './local-server-identity.service.js';

type LocalServerModuleOptions = {
  appRoot: string;
  installMode: 'git' | 'npm';
  version: string | null;
};

type LocalServerModule = {
  healthRouter: Router;
  publishMarker: (listener: { host: string; port: number; url: string }) => Promise<void>;
  removeMarker: () => Promise<void>;
};

/**
 * Builds the health route and the marker lifecycle for the server entrypoint,
 * which mounts the router at `/health` and publishes the marker once it listens.
 */
export function createLocalServerModule(options: LocalServerModuleOptions): LocalServerModule {
  const identity = createLocalServerIdentityService({
    ...options,
    markerPath: path.join(os.homedir(), '.cloudcli', 'local-server.json'),
    pid: process.pid,
  });

  return {
    healthRouter: createHealthRouter(identity, options),
    publishMarker: identity.publishMarker,
    removeMarker: identity.removeMarker,
  };
}
