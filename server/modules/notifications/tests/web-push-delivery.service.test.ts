import assert from 'node:assert/strict';
import type dns from 'node:dns';
import https from 'node:https';
import test from 'node:test';

import { createWebPushDelivery, isAllowedPushEndpoint } from '@/modules/notifications/services/web-push-delivery.service.js';

const subscription = (endpoint: string) => ({ endpoint, keys: { p256dh: 'key', auth: 'auth' } });

test('push endpoints are https and outside the blocked ranges', () => {
  assert.equal(isAllowedPushEndpoint('https://updates.push.services.example/wpush/v2/abc'), true);
  for (const endpoint of [
    'http://updates.push.services.example/x',
    'https://169.254.169.254/x',
    'https://[::ffff:169.254.169.254]/x',
    'https://[::169.254.169.254]/x',
    'https://[2002:a9fe:a9fe::1]/x',
    'file:///etc/passwd',
    'not a url',
  ]) {
    assert.equal(isAllowedPushEndpoint(endpoint), false, endpoint);
  }
});

test('a stored endpoint outside the policy is not sent to', async () => {
  let sends = 0;
  const deliver = createWebPushDelivery({
    send: async () => { sends += 1; },
    resolveHost: (() => undefined) as unknown as typeof dns.lookup,
  });
  await assert.rejects(deliver(subscription('https://169.254.169.254/x'), '{}'), /not allowed/);
  assert.equal(sends, 0);
});

test('sends time out and connect through the guarded lookup', async () => {
  let passed: { timeout?: number; agent?: https.Agent } = {};
  const deliver = createWebPushDelivery({
    send: async (_subscription, _payload, options) => {
      passed = options;
    },
    resolveHost: ((_host: string, _options: unknown, callback: (...args: unknown[]) => void) => {
      setImmediate(() => callback(null, [{ address: '169.254.169.254', family: 4 }]));
    }) as unknown as typeof dns.lookup,
  });
  await deliver(subscription('https://push.example/x'), '{}');
  assert.ok(passed.timeout && passed.timeout <= 30_000);
  assert.ok(passed.agent instanceof https.Agent);

  const error = await new Promise<NodeJS.ErrnoException>((resolve) => {
    https.get('https://push.example/x', { agent: passed.agent }).on('error', resolve);
  });
  assert.equal(error.code, 'EWEBHOOKBLOCKED');
});
