import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { safeStorage } from 'electron';

import { writePrivateFile } from './privateFile.js';
import { getHttpOrigin } from './urlPolicy.js';

const CLOUD_API_TIMEOUT_MS = 15000;

function encryptSecret(secret) {
  if (!safeStorage.isEncryptionAvailable()) {
    return { encrypted: false, value: secret };
  }

  return {
    encrypted: true,
    value: safeStorage.encryptString(secret).toString('base64'),
  };
}

function decryptSecret(record) {
  if (!record?.value) return null;
  if (!record.encrypted) return record.value;
  try {
    return safeStorage.decryptString(Buffer.from(record.value, 'base64'));
  } catch {
    return null;
  }
}

/** Whether a request ended because another account, or none, is current now. */
export function isAccountChangedError(error) {
  return error?.code === 'ACCOUNT_CHANGED';
}

function accountChangedError() {
  return Object.assign(new Error('The CloudCLI account changed while the request was running.'), {
    code: 'ACCOUNT_CHANGED',
  });
}

function isUsableEnvironment(environment) {
  return Boolean(environment) && typeof environment === 'object'
    && ['string', 'number'].includes(typeof environment.id) && environment.id !== '';
}

/**
 * Holds the connected cloud account and talks to the control plane for it.
 *
 * `cloudAccount` is replaced, never changed, whenever the account changes, so
 * comparing the object tells whether work started for one account may go on.
 */
export class CloudController {
  constructor({ storePath, controlPlaneUrl, onChange, onAccountInvalidated, onInsecureStorage }) {
    this.storePath = storePath;
    this.controlPlaneUrl = controlPlaneUrl;
    this.onChange = onChange;
    this.onAccountInvalidated = onAccountInvalidated;
    this.onInsecureStorage = onInsecureStorage;
    this.cloudAccount = null;
    this.cloudEnvironments = [];
    this.authState = 'logged_out';
  }

  getAccount() {
    return this.cloudAccount;
  }

  getAuthState() {
    return this.authState;
  }

  getEnvironments() {
    return this.cloudEnvironments;
  }

  getEnvironmentUrl(environment) {
    return environment.access_url || `https://${environment.subdomain}.cloudcli.ai`;
  }

  /** Where to open an environment signed in, and the origins that open passes through. */
  async getEnvironmentLaunch(environment) {
    const environmentUrl = this.getEnvironmentUrl(environment);
    const data = await this.cloudApi(this.getEnvironmentPath(environment, 'launch'), {
      method: 'POST',
    });

    return {
      url: data.launch_url || data.environment_url || environmentUrl,
      origins: [data.launch_url, data.environment_url].map(getHttpOrigin).filter(Boolean),
    };
  }

  findEnvironment(environmentId) {
    return this.cloudEnvironments.find((item) => item.id === environmentId) || null;
  }

  /**
   * The API path of an environment of the current account. A menu or dialog that
   * was open during an account change still holds one of the previous account.
   */
  getEnvironmentPath(environment, action) {
    if (!this.findEnvironment(environment?.id)) {
      throw new Error('Environment not found. Refresh and try again.');
    }
    return `/api/v1/environments/${encodeURIComponent(environment.id)}/${action}`;
  }

  async loadCloudAccount() {
    try {
      // Older versions wrote the file with the default mode.
      await fs.chmod(this.storePath, 0o600).catch(() => {});
      const raw = await fs.readFile(this.storePath, 'utf8');
      const stored = JSON.parse(raw);
      const apiKey = decryptSecret(stored.apiKey);
      this.cloudAccount = {
        deviceId: stored.deviceId || crypto.randomUUID(),
        email: stored.email || null,
        apiKey: apiKey || null,
      };
      this.authState = apiKey ? 'connected' : (stored.email ? 'expired' : 'logged_out');
      return this.cloudAccount;
    } catch {
      this.cloudAccount = {
        deviceId: crypto.randomUUID(),
        email: null,
        apiKey: null,
      };
      this.authState = 'logged_out';
      return this.cloudAccount;
    }
  }

  async saveCloudAccount(account) {
    const payload = {
      deviceId: account.deviceId || crypto.randomUUID(),
      email: account.email || null,
      apiKey: account.apiKey ? encryptSecret(account.apiKey) : null,
    };

    await this.writeStore(payload);
    if (payload.apiKey && !payload.apiKey.encrypted) this.onInsecureStorage?.();
    this.cloudAccount = {
      deviceId: payload.deviceId,
      email: payload.email,
      apiKey: account.apiKey || null,
    };
    this.authState = account.apiKey ? 'connected' : 'logged_out';
    this.onChange?.();
    return this.cloudAccount;
  }

  async writeStore(payload) {
    await writePrivateFile(this.storePath, JSON.stringify(payload, null, 2));
  }

  async clearCloudAccount() {
    this.cloudAccount = {
      deviceId: crypto.randomUUID(),
      email: null,
      apiKey: null,
    };
    this.cloudEnvironments = [];
    this.authState = 'logged_out';
    await fs.rm(this.storePath, { force: true });
    this.onChange?.();
  }

  async invalidateCloudAccount() {
    this.cloudEnvironments = [];
    if (!this.cloudAccount) {
      this.cloudAccount = {
        deviceId: crypto.randomUUID(),
        email: null,
        apiKey: null,
      };
    } else {
      this.cloudAccount = {
        ...this.cloudAccount,
        apiKey: null,
      };
    }
    this.authState = this.cloudAccount.email ? 'expired' : 'logged_out';
    const payload = {
      deviceId: this.cloudAccount.deviceId,
      email: this.cloudAccount.email || null,
      apiKey: null,
    };
    await this.writeStore(payload);
    this.onChange?.();
    await this.onAccountInvalidated?.();
  }

  async cloudApi(pathname, options = {}) {
    const account = this.cloudAccount;
    if (!account?.apiKey) {
      throw new Error('Connect your CloudCLI account first.');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CLOUD_API_TIMEOUT_MS);
    let response;

    try {
      response = await fetch(`${this.controlPlaneUrl}${pathname}`, {
        ...options,
        // A redirect would carry the key to wherever it points.
        redirect: 'error',
        signal: options.signal || controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': account.apiKey,
          ...(options.headers || {}),
        },
      });
    } catch (error) {
      if (this.cloudAccount !== account) throw accountChangedError();
      if (error?.name === 'AbortError') {
        throw new Error(`CloudCLI API request timed out after ${Math.round(CLOUD_API_TIMEOUT_MS / 1000)} seconds.`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    const body = await response.json().catch(() => ({}));
    if (this.cloudAccount !== account) throw accountChangedError();
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        await this.invalidateCloudAccount();
      }
      throw new Error(body.error || `CloudCLI API request failed: ${response.status}`);
    }

    return body;
  }

  async refreshCloudEnvironments() {
    if (!this.cloudAccount?.apiKey) {
      this.cloudEnvironments = [];
      this.onChange?.();
      return [];
    }

    const data = await this.cloudApi('/api/v1/environments');
    this.cloudEnvironments = Array.isArray(data.environments) ? data.environments.filter(isUsableEnvironment) : [];
    this.onChange?.();
    return this.cloudEnvironments;
  }

  async startEnvironment(environment) {
    await this.cloudApi(this.getEnvironmentPath(environment, 'start'), {
      method: 'POST',
    });
  }

  async stopEnvironment(environment) {
    await this.cloudApi(this.getEnvironmentPath(environment, 'stop'), {
      method: 'POST',
    });
  }

  async getEnvironmentCredentials(environment) {
    return this.cloudApi(this.getEnvironmentPath(environment, 'credentials'));
  }

  async startEnvironmentAndWait(environment, timeoutMs) {
    const account = this.cloudAccount;
    await this.startEnvironment(environment);

    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const environments = await this.refreshCloudEnvironments();
      const current = environments.find((env) => env.id === environment.id);
      if (current?.status === 'running') {
        return current;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (this.cloudAccount !== account) throw accountChangedError();
    }

    throw new Error(`${environment.name} did not become ready in time.`);
  }

  /** The page that connects an account. Its answer is bound to `state`. */
  buildConnectUrl({ state, callbackUrl }) {
    if (!this.cloudAccount?.deviceId) {
      this.cloudAccount = {
        deviceId: crypto.randomUUID(),
        email: null,
        apiKey: null,
      };
    }

    const connectUrl = new URL('/auth/app-connect', this.controlPlaneUrl);
    connectUrl.searchParams.set('device_id', this.cloudAccount.deviceId);
    connectUrl.searchParams.set('callback_url', callbackUrl);
    connectUrl.searchParams.set('state', state);
    connectUrl.searchParams.set('app_surface', 'cloudcli_desktop');
    connectUrl.searchParams.set('client_platform', 'desktop');
    return connectUrl.toString();
  }
}
