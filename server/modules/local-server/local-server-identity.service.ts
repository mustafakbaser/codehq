import { createHmac, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';

import { readRegularFile, writeSecretFile } from '@/shared/utils.js';

/** A marker is a few hundred bytes; anything larger is not one. */
const MAX_MARKER_BYTES = 64 * 1024;

/**
 * Only random-looking challenges are signed, so the endpoint cannot be used to
 * obtain a signature over text somebody else chose.
 */
const CHALLENGE_PATTERN = /^[0-9a-f]{32,128}$/i;

type LocalServerIdentityOptions = {
  markerPath: string;
  pid: number;
  appRoot: string;
  installMode: 'git' | 'npm';
};

type ProofRequest = {
  challenge: unknown;
  localAddress: string | undefined;
  localPort: number | undefined;
};

function normalizeSocketAddress(address: string): string {
  // Both ends must sign the same text: a dual-stack listener reports IPv4 peers
  // in their mapped form, and link-local addresses carry an interface name.
  return address.toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '').replace(/%.*$/, '');
}

/**
 * Lets programs of the same OS user recognize this server process.
 *
 * Any local user can listen on a loopback port and answer like this server does.
 * A secret that only the owner can read is written to the marker file, and a
 * client that read it can ask for a proof. The proof names the address and port
 * the connection arrived on, so a listener elsewhere cannot pass it on as its own.
 * Used by the local-server module for the health route and the server lifecycle.
 */
export function createLocalServerIdentityService(options: LocalServerIdentityOptions) {
  const secret = randomBytes(32).toString('hex');

  return {
    /** Answers a challenge, or returns null when it is not one. */
    createProof({ challenge, localAddress, localPort }: ProofRequest): string | null {
      if (typeof challenge !== 'string' || !CHALLENGE_PATTERN.test(challenge) || !localAddress || !localPort) {
        return null;
      }
      return createHmac('sha256', secret)
        .update(`cloudcli-local-server|v1|${challenge}|${normalizeSocketAddress(localAddress)}|${localPort}`)
        .digest('hex');
    },

    /** Announces this process as the user's running local server. */
    async publishMarker(listener: { host: string; port: number; url: string }): Promise<void> {
      const marker = {
        pid: options.pid,
        ...listener,
        installMode: options.installMode,
        appRoot: options.appRoot,
        secret,
        updatedAt: new Date().toISOString(),
      };
      await writeSecretFile(options.markerPath, JSON.stringify(marker, null, 2));
    },

    /** Removes the marker unless another server process has replaced it. */
    async removeMarker(): Promise<void> {
      try {
        const marker = JSON.parse((await readRegularFile(options.markerPath, MAX_MARKER_BYTES)).toString('utf8'));
        if (marker?.pid && marker.pid !== options.pid) {
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return;
        }
      }
      await rm(options.markerPath, { force: true });
    },
  };
}
