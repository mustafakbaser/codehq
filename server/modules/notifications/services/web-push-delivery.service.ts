import dns from 'node:dns';
import https from 'node:https';
import { createRequire } from 'node:module';

import { checkWebhookUrl, createGuardedLookup } from '@/modules/notifications/services/webhook-notifications.service.js';

// web-push ships no type declarations.
const webPush = createRequire(import.meta.url)('web-push') as { sendNotification: SendWebPushRequest };

type WebPushSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

type SendWebPushRequest = (
  subscription: WebPushSubscription,
  payload: string,
  options: { agent: https.Agent; timeout: number },
) => Promise<unknown>;

type WebPushDeliveryOptions = {
  send: SendWebPushRequest;
  resolveHost: typeof dns.lookup;
};

// Per send, without any response from the push service.
const PUSH_TIMEOUT_MS = 10_000;

/**
 * Used by Settings before it stores a subscription and by web push delivery
 * before it sends to one. Push services are reached over https; the endpoint
 * comes from the client, so it has to pass the webhook destination policy.
 */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  return !('errorCode' in checkWebhookUrl(endpoint, false));
}

/** Builds web push delivery. Exported so tests can replace the sender and DNS. */
export function createWebPushDelivery({ send, resolveHost }: WebPushDeliveryOptions) {
  const agent = new https.Agent({ keepAlive: false, lookup: createGuardedLookup(resolveHost) });

  return async (subscription: WebPushSubscription, payload: string): Promise<void> => {
    if (!isAllowedPushEndpoint(subscription.endpoint)) {
      throw new Error('Push endpoint is not allowed');
    }
    await send(subscription, payload, { agent, timeout: PUSH_TIMEOUT_MS });
  };
}

/** Used by the notification orchestrator's web push channel. */
export const sendWebPush = createWebPushDelivery({
  send: (subscription, payload, options) => webPush.sendNotification(subscription, payload, options),
  resolveHost: dns.lookup,
});
