import { getHttpOrigin } from './urlPolicy.js';

const DESCRIPTIONS = {
  'clipboard-read': 'read the clipboard',
  media: 'use the microphone or camera',
};

/**
 * Decides which permissions a page in a tab gets.
 *
 * Only the top frame of the origin the tab was opened for can have any. The
 * local server is the user's own program and gets them; an environment gets
 * notifications, and has to be allowed by the user for the rest, once per run.
 */
export class PermissionPolicy {
  constructor({ getTabTarget, ask }) {
    this.getTabTarget = getTabTarget;
    this.ask = ask;
    this.decisions = new Map();
  }

  getScopedTarget(contents, permission, requestingUrl, details) {
    if (permission !== 'notifications' && !DESCRIPTIONS[permission]) return null;
    const target = contents ? this.getTabTarget(contents) : null;
    if (!target || details?.isMainFrame === false) return null;
    const requested = requestingUrl || details?.requestingUrl || details?.securityOrigin;
    if (getHttpOrigin(requested) !== target.origin) return null;
    // The page that asks has to be the one that is showing.
    return getHttpOrigin(contents.getURL()) === target.origin ? target : null;
  }

  isAlwaysAllowed(target, permission) {
    return target.kind === 'local' || permission === 'notifications';
  }

  check(contents, permission, requestingOrigin, details) {
    const target = this.getScopedTarget(contents, permission, requestingOrigin, details);
    if (!target) return false;
    return this.isAlwaysAllowed(target, permission)
      || this.decisions.get(`${target.origin} ${permission}`) === true;
  }

  async request(contents, permission, details) {
    const target = this.getScopedTarget(contents, permission, undefined, details);
    if (!target) return false;
    if (this.isAlwaysAllowed(target, permission)) return true;

    const key = `${target.origin} ${permission}`;
    if (!this.decisions.has(key)) {
      // Kept as a promise meanwhile, so a page that asks repeatedly opens one dialog.
      this.decisions.set(key, this.ask({ origin: target.origin, description: DESCRIPTIONS[permission] }).catch(() => false));
    }
    const allowed = await this.decisions.get(key);
    this.decisions.set(key, allowed === true);
    return allowed === true;
  }

  /** Another account starts without the answers given for this one. */
  reset() {
    this.decisions.clear();
  }
}
