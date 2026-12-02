import type { IncomingHttpHeaders } from 'node:http';
import net from 'node:net';
import os from 'node:os';

import type { NextFunction, Request, Response } from 'express';

import { AppError } from '@/shared/utils.js';

type RequestOriginPolicyOptions = {
  /** Comma-separated origins that may call this server besides its own pages. */
  allowedOrigins?: string;
  /** Comma-separated host names that may create the first account. */
  allowedHosts?: string;
  /** Port of the Vite dev server when the server runs from source, else null. */
  devServerPort: string | null;
  /** Addresses of this machine; replaced in tests. */
  listLocalAddresses?: () => string[];
};

function splitList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function parseOrigin(value: string): URL | null {
  const url = parseUrl(value);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url : null;
}

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '');
}

/** Lower-cased name without port or IPv6 brackets. */
function readHostname(host: string): string | null {
  const url = parseUrl(`http://${host}`);
  return url && url.hostname ? stripBrackets(url.hostname) : null;
}

function isLoopbackName(hostname: string): boolean {
  return hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === '::1'
    || (net.isIPv4(hostname) && hostname.startsWith('127.'));
}

function listInterfaceAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((addresses) =>
    (addresses ?? []).map(({ address }) => address));
}

/**
 * Decides which browser pages may talk to the server. Exported for Auth tests;
 * everything else uses the `requestOriginPolicy` below.
 *
 * A request without an Origin header is not from a cross-site page (browsers
 * send it there), so it passes and still needs its credential. The Origin is
 * compared with the Host header, which a TLS-terminating proxy usually passes
 * on. X-Forwarded-Host is ignored because any client can send it.
 */
export function createRequestOriginPolicy(options: RequestOriginPolicyOptions) {
  const listLocalAddresses = options.listLocalAddresses ?? listInterfaceAddresses;
  const allowedOrigins = new Set<string>();
  const allowedHosts = new Set<string>();

  for (const entry of splitList(options.allowedOrigins)) {
    const origin = parseOrigin(entry);
    if (!origin) {
      console.warn('[WARN] Ignoring an entry of CLOUDCLI_ALLOWED_ORIGINS that is not an http(s) origin:', entry);
      continue;
    }
    allowedOrigins.add(origin.origin);
    allowedHosts.add(stripBrackets(origin.hostname));
  }
  for (const entry of splitList(options.allowedHosts)) {
    const hostname = readHostname(entry);
    if (hostname) {
      allowedHosts.add(hostname);
    }
  }

  /**
   * The Vite proxy sends API requests with the backend's own Host, so the page
   * of a source checkout is recognized by the dev server's port instead. Only
   * addresses of this machine count; a name could point here through DNS.
   */
  function isDevServerOrigin(origin: URL): boolean {
    if (!options.devServerPort || origin.port !== options.devServerPort) {
      return false;
    }
    const hostname = stripBrackets(origin.hostname);
    return isLoopbackName(hostname) || listLocalAddresses().includes(hostname);
  }

  function isOriginAllowed(headers: IncomingHttpHeaders): boolean {
    if (headers.origin === undefined) {
      return true;
    }
    const origin = parseOrigin(headers.origin);
    if (!origin) {
      return false;
    }
    if (allowedOrigins.has(origin.origin)) {
      return true;
    }
    // Parsed with the page's scheme, so that `host` and `host:443` are equal.
    const requested = headers.host ? parseUrl(`${origin.protocol}//${headers.host}`) : null;
    return (requested !== null && requested.host === origin.host) || isDevServerOrigin(origin);
  }

  /**
   * Whether a host is certain to be this server rather than a name somebody
   * else controls. DNS rebinding needs such a name, so IP addresses qualify.
   */
  function isTrustedHost(host: string): boolean {
    const hostname = stripBrackets(host);
    return isLoopbackName(hostname) || net.isIP(hostname) !== 0 || allowedHosts.has(hostname);
  }

  return {
    isOriginAllowed,
    isTrustedHost,

    /** Whether the first account may be created at this address. */
    isSetupAllowed(headers: IncomingHttpHeaders): boolean {
      const hostname = headers.host ? readHostname(headers.host) : null;
      if (!hostname || !isTrustedHost(hostname)) {
        return false;
      }
      // A proxy can replace Host, so the page's own address has to pass too.
      if (headers.origin === undefined) {
        return true;
      }
      const origin = parseOrigin(headers.origin);
      return origin !== null && isTrustedHost(stripBrackets(origin.hostname));
    },
  };
}

/**
 * Used by the server entrypoint (CORS, the development redirect and WebSocket
 * upgrades) and by the Auth routes (creating the first account).
 */
export const requestOriginPolicy = createRequestOriginPolicy({
  allowedOrigins: process.env.CLOUDCLI_ALLOWED_ORIGINS,
  allowedHosts: process.env.CLOUDCLI_ALLOWED_HOSTS,
  // Only a source checkout runs TypeScript; a build has no dev server.
  devServerPort: import.meta.url.endsWith('.ts') ? String(process.env.VITE_PORT || 5173) : null,
});

/** Used by the server entrypoint to refuse API calls from pages of other sites. */
export function requireAllowedOrigin(req: Request, _res: Response, next: NextFunction): void {
  if (requestOriginPolicy.isOriginAllowed(req.headers)) {
    next();
    return;
  }
  next(new AppError(
    'Requests from this address are not allowed. If you reach CodeHQ through a reverse proxy, have it pass on the '
      + 'Host header or add the address to CLOUDCLI_ALLOWED_ORIGINS and restart the server.',
    { code: 'ORIGIN_NOT_ALLOWED', statusCode: 403 },
  ));
}
