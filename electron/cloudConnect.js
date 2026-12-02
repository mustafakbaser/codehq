import crypto from 'node:crypto';

const CALLBACK_TTL_MS = 10 * 60 * 1000;
const API_KEY_PATTERN = /^[\x21-\x7e]{1,1024}$/;

function sameSecret(a, b) {
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

/** Text from a link that is about to be shown in a dialog. */
function toDisplayText(value) {
  return String(value || '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 200);
}

/**
 * Binds the account callback link to the connect request that caused it.
 *
 * Any web page can open a callback link, so a link is only as good as the
 * one-time state it carries. The state is sent as a parameter of the connect
 * page and inside the callback URL; a service that returns neither leaves the
 * decision to the user.
 */
export class CloudConnectRequests {
  constructor({ callbackUrl, now = Date.now } = {}) {
    this.callbackUrl = new URL(callbackUrl);
    this.now = now;
    this.pending = null;
  }

  /** Starts a request, which replaces an earlier unanswered one. */
  begin() {
    const state = crypto.randomBytes(32).toString('base64url');
    const callbackUrl = new URL(this.callbackUrl);
    callbackUrl.searchParams.set('state', state);
    this.pending = { state, startedAt: this.now() };
    return { state, callbackUrl: callbackUrl.toString() };
  }

  cancel() {
    this.pending = null;
  }

  isCurrent(request) {
    return Boolean(request)
      && this.pending === request
      && this.now() - request.startedAt <= CALLBACK_TTL_MS;
  }

  /**
   * Classifies a link:
   * - `ignored`: not an account callback at all,
   * - `refused`: a callback that must not change the account,
   * - `accepted`: it answers the pending request, which is now used up,
   * - `unconfirmed`: it carries no state; call `confirm` once the user agreed.
   */
  evaluate(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { outcome: 'ignored' };
    }
    if (
      parsed.protocol !== this.callbackUrl.protocol
      || parsed.hostname !== this.callbackUrl.hostname
      || parsed.pathname.replace(/\/$/, '') !== this.callbackUrl.pathname
    ) {
      return { outcome: 'ignored' };
    }

    const request = this.pending;
    if (!this.isCurrent(request)) {
      return { outcome: 'refused', reason: 'No recent CloudCLI account connection was started from this app.' };
    }

    // The service may repeat the parameter: once from the callback URL and once
    // on its own. Every copy has to match.
    const states = parsed.searchParams.getAll('state');
    if (!states.every((state) => sameSecret(state, request.state))) {
      return { outcome: 'refused', reason: 'This link does not answer the connection started from this app.' };
    }

    const apiKey = parsed.searchParams.get('api_key');
    if (!apiKey) {
      return { outcome: 'refused', reason: 'The callback did not include an API key.' };
    }
    if (!API_KEY_PATTERN.test(apiKey)) {
      return { outcome: 'refused', reason: 'The callback included an invalid API key.' };
    }

    const account = { apiKey, email: toDisplayText(parsed.searchParams.get('email')) || null };
    if (states.length) {
      this.pending = null;
      return { outcome: 'accepted', account };
    }
    return { outcome: 'unconfirmed', account, request };
  }

  /** Uses up the request of an `unconfirmed` callback. False if it is no longer open. */
  confirm(request) {
    if (!this.isCurrent(request)) return false;
    this.pending = null;
    return true;
  }
}
