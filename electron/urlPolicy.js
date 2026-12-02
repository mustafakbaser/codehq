import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Decisions about URLs the desktop app loads, opens or accepts messages from.
 * Nothing here needs Electron, so the rules can be tested on their own.
 */

const EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);

export function parseUrl(value) {
  try {
    return new URL(String(value));
  } catch {
    return null;
  }
}

/** The origin of an http(s) URL, or null for anything else. */
export function getHttpOrigin(value) {
  const parsed = parseUrl(value);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null;
  return parsed.origin;
}

export function isLoopbackHostname(hostname) {
  return hostname === 'localhost'
    || hostname === '[::1]'
    || hostname === '::1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/** Credentials are sent over TLS, or to this computer only. */
export function isCredentialSafeUrl(value) {
  const parsed = parseUrl(value);
  if (!parsed) return false;
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname));
}

/**
 * Returns the URL to hand to the operating system, or null when it must not be.
 * Other schemes start whichever program registered them, with arguments chosen
 * by the page, and the system asks nobody.
 */
export function getAllowedExternalUrl(value) {
  const parsed = parseUrl(value);
  if (!parsed || !EXTERNAL_PROTOCOLS.has(parsed.protocol)) return null;
  if (parsed.protocol !== 'mailto:' && (!parsed.hostname || parsed.username || parsed.password)) return null;
  return parsed.toString();
}

/** Whether a page may navigate a view that was opened for these origins. */
export function isAllowedNavigation(url, allowedOrigins) {
  const origin = getHttpOrigin(url);
  return Boolean(origin) && [...allowedOrigins].includes(origin);
}

/** URLs can carry one-time launch tokens, so messages show their origin only. */
export function describeUrl(value) {
  return getHttpOrigin(value) || 'the requested address';
}

/**
 * Whether an IPC message comes from the launcher document itself. The bridge it
 * uses controls the whole app, so a child frame or any other page is refused.
 */
export function isLauncherFrame(frame, launcherPath) {
  if (!frame || frame.parent) return false;
  const url = parseUrl(frame.url);
  if (url?.protocol !== 'file:') return false;
  try {
    // Compared as paths, because URL encodings of one path can differ.
    return path.relative(fileURLToPath(url), launcherPath) === '';
  } catch {
    return false;
  }
}

/** Whether an IPC message comes from the top frame of a page on one of these origins. */
export function isPageFrame(frame, allowedOrigins) {
  if (!frame || frame.parent) return false;
  return isAllowedNavigation(frame.url, allowedOrigins);
}

/** Whether a cookie belongs to the host or to one of its subdomains. */
export function isCookieOfHost(cookieDomain, hostname) {
  const domain = String(cookieDomain || '').replace(/^\./, '').toLowerCase();
  const host = String(hostname || '').toLowerCase();
  return Boolean(host) && (domain === host || domain.endsWith(`.${host}`));
}
