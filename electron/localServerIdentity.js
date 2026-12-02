import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';

const HEALTH_TIMEOUT_MS = 1000;
const MAX_HEALTH_BYTES = 16 * 1024;
const MAX_MARKER_BYTES = 64 * 1024;

function normalizeSocketAddress(address) {
  return address.toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '').replace(/%.*$/, '');
}

function requestHealth(url, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      request.destroy();
      resolve(value);
    };
    // The socket of this very request is the one whose address gets proven, so
    // it must not come from a pool.
    const request = http.get(url, { agent: false }, (response) => {
      const { remoteAddress, remotePort } = response.socket;
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_HEALTH_BYTES) settle(null);
      });
      response.on('end', () => {
        try {
          settle(response.statusCode === 200 ? { json: JSON.parse(body), remoteAddress, remotePort } : null);
        } catch {
          settle(null);
        }
      });
      response.on('error', () => settle(null));
      response.on('close', () => settle(null));
    });
    const deadline = setTimeout(() => settle(null), timeoutMs);
    request.on('error', () => settle(null));
  });
}

/** Whether something that answers like a local server is there. Says nothing about whose it is. */
export async function looksLikeLocalServer(baseUrl, timeoutMs = HEALTH_TIMEOUT_MS) {
  const health = await requestHealth(new URL('/health', baseUrl), timeoutMs);
  return health?.json?.status === 'ok' && typeof health.json.installMode === 'string';
}

/**
 * Asks the server at `baseUrl` to prove that it knows `secret`, which only
 * programs of this OS user can read, and returns the URL it proved, or null.
 *
 * The proof covers the address and port the answer came from, so a listener
 * that forwards the challenge to the real server elsewhere fails. The returned
 * URL is that numeric address: a name such as localhost could lead a later
 * request to another listener on the same port.
 */
export async function proveLocalServer(baseUrl, secret, timeoutMs = HEALTH_TIMEOUT_MS) {
  if (!secret) return null;
  const challenge = crypto.randomBytes(32).toString('hex');
  const url = new URL('/health', baseUrl);
  url.searchParams.set('nonce', challenge);

  const health = await requestHealth(url, timeoutMs);
  if (health?.json?.status !== 'ok' || typeof health.json.proof !== 'string') return null;
  if (!health.remoteAddress || !health.remotePort) return null;

  const address = normalizeSocketAddress(health.remoteAddress);
  const expected = crypto.createHmac('sha256', secret)
    .update(`cloudcli-local-server|v1|${challenge}|${address}|${health.remotePort}`)
    .digest();
  const actual = Buffer.from(health.json.proof, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

  return `http://${address.includes(':') ? `[${address}]` : address}:${health.remotePort}`;
}

/**
 * Reads the file a running server leaves in the user's folder. The secret is
 * used only when nobody else could have read or written it.
 */
export async function readServerMarker(markerPath) {
  let handle;
  try {
    handle = await fs.open(markerPath, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_MARKER_BYTES) return null;
    const marker = JSON.parse(await handle.readFile('utf8'));
    const isPrivate = process.platform === 'win32'
      || (info.uid === process.getuid() && (info.mode & 0o077) === 0);
    return {
      url: typeof marker.url === 'string' ? marker.url : null,
      host: typeof marker.host === 'string' ? marker.host : null,
      port: Number.isInteger(marker.port) ? marker.port : null,
      secret: isPrivate && typeof marker.secret === 'string' && marker.secret.length >= 32 ? marker.secret : null,
    };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}
