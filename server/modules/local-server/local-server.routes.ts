import express from 'express';

import type { createLocalServerIdentityService } from './local-server-identity.service.js';

type HealthDetails = {
  installMode: 'git' | 'npm';
  version: string | null;
};

/**
 * Creates the public health route mounted by the local-server module. The web
 * client reads `installMode` and `version`; the desktop app also sends a
 * challenge in `nonce` and checks the returned proof.
 */
export function createHealthRouter(
  identity: Pick<ReturnType<typeof createLocalServerIdentityService>, 'createProof'>,
  details: HealthDetails,
): express.Router {
  const router = express.Router();

  router.get('/', (request, response) => {
    const proof = identity.createProof({
      challenge: request.query.nonce,
      localAddress: request.socket.localAddress,
      localPort: request.socket.localPort,
    });

    // The details are for the page this server serves; a page on another origin
    // has no use for them.
    response.removeHeader('Access-Control-Allow-Origin');
    response.set('Cache-Control', 'no-store');
    response.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      installMode: details.installMode,
      version: details.version,
      ...(proof ? { proof } : {}),
    });
  });

  return router;
}
