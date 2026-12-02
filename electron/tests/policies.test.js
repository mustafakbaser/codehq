import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { CloudConnectRequests } from '../cloudConnect.js';
import { PermissionPolicy } from '../permissionPolicy.js';
import { buildSshCommand, getIdeSshTarget, getSshTarget } from '../sshTarget.js';
import {
  getAllowedExternalUrl,
  getHttpOrigin,
  isAllowedNavigation,
  isCookieOfHost,
  isCredentialSafeUrl,
  isLauncherFrame,
  isPageFrame,
} from '../urlPolicy.js';

test('only web and mail addresses are handed to the operating system', () => {
  for (const url of ['https://example.test/a?b=c', 'http://localhost:5173/', 'http://192.168.1.20:3001/', 'mailto:a@example.test']) {
    assert.equal(getAllowedExternalUrl(url), new URL(url).toString());
  }
  for (const url of [
    'file:///etc/passwd', 'smb://host/share', 'cloudcli://auth/callback', 'vscode://x', 'javascript:1', 'data:text/html,x',
    'ms-msdt:/id', 'ssh://host', '\\\\host\\share', 'https://user:password@example.test/', '', null, undefined,
  ]) {
    assert.equal(getAllowedExternalUrl(url), null, String(url));
  }
});

test('credentials go over TLS or stay on this computer', () => {
  for (const url of ['https://a.test', 'http://127.0.0.1:1', 'http://localhost', 'http://[::1]:2']) assert.equal(isCredentialSafeUrl(url), true);
  for (const url of ['http://a.test', 'http://127.0.0.1.a.test', 'http://192.168.1.2', 'ws://a.test', 'x']) assert.equal(isCredentialSafeUrl(url), false);
});

test('a page may navigate within its exact origins only', () => {
  const origins = ['https://a.cloudcli.ai'];
  assert.equal(isAllowedNavigation('https://a.cloudcli.ai/x', origins), true);
  for (const url of ['https://b.cloudcli.ai/', 'http://a.cloudcli.ai/', 'https://a.cloudcli.ai.evil.test/', 'https://a.cloudcli.ai:444/', 'file:///a', 'about:blank']) {
    assert.equal(isAllowedNavigation(url, origins), false, url);
  }
  assert.equal(isAllowedNavigation('https://a.cloudcli.ai/', []), false);
  assert.equal(getHttpOrigin('file:///a'), null);
});

test('senders are identified by their top frame', () => {
  const launcher = path.resolve('/Applications/Cloud CLI #1/launcher/index.html');
  const { href } = pathToFileURL(launcher);
  assert.equal(isLauncherFrame({ url: `${href}?modal=1&sheet=x`, parent: null }, launcher), true);
  assert.equal(isLauncherFrame({ url: href, parent: {} }, launcher), false);
  assert.equal(isLauncherFrame({ url: pathToFileURL('/tmp/index.html').href, parent: null }, launcher), false);
  assert.equal(isLauncherFrame({ url: 'https://example.test/', parent: null }, launcher), false);
  assert.equal(isLauncherFrame(null, launcher), false);

  assert.equal(isPageFrame({ url: 'https://a.test/x', parent: null }, ['https://a.test']), true);
  assert.equal(isPageFrame({ url: 'https://a.test/x', parent: {} }, ['https://a.test']), false);
  assert.equal(isPageFrame({ url: 'https://b.test/x', parent: null }, ['https://a.test']), false);
  assert.equal(isPageFrame(null, ['https://a.test']), false);
});

test('cookies belong to a host by its exact name or a subdomain', () => {
  assert.equal(isCookieOfHost('.cloudcli.ai', 'cloudcli.ai'), true);
  assert.equal(isCookieOfHost('env.cloudcli.ai', 'cloudcli.ai'), true);
  assert.equal(isCookieOfHost('notcloudcli.ai', 'cloudcli.ai'), false);
  assert.equal(isCookieOfHost('cloudcli.ai.evil.test', 'cloudcli.ai'), false);
});

test('ssh destinations are plain user and host names', () => {
  const environment = { name: "api'; rm -rf ~ #" };
  assert.equal(getSshTarget({ ssh_command: 'ssh dev@ssh.example.test' }), 'dev@ssh.example.test');
  assert.equal(getSshTarget({ username: 'dev' }), 'dev@ssh.cloudcli.ai');
  assert.equal(getIdeSshTarget({ username: 'dev', ssh_command: 'ssh other@ssh.example.test' }), 'dev@ssh.example.test');
  assert.equal(
    buildSshCommand({ username: 'dev' }, environment),
    "ssh -t -- 'dev@ssh.cloudcli.ai' 'cd /workspace/apirm-rf && exec $SHELL -l'",
  );

  for (const credentials of [
    { ssh_command: 'ssh -oProxyCommand=touch@x' },
    { ssh_command: 'ssh -p 22' },
    { ssh_command: 'ssh dev@-oProxyCommand=x' },
    { ssh_command: 'ssh x\u0015echo@host' },
    { ssh_command: "ssh dev'@host" },
    { ssh_command: 'ssh dev@host"' },
    { ssh_command: 'ssh @host' },
    { username: '-l root' },
    { username: 'a\nb' },
    {},
  ]) {
    assert.throws(() => getSshTarget(credentials), /invalid SSH/, JSON.stringify(credentials));
  }
});

test('a connect callback is bound to its request, its time and one use', () => {
  let now = 1000;
  const requests = new CloudConnectRequests({ callbackUrl: 'cloudcli://auth/callback', now: () => now });
  const link = (state, extra = '') => `cloudcli://auth/callback?${state === null ? '' : `state=${state}&`}api_key=KEY&email=a%40b.test${extra}`;

  assert.equal(requests.evaluate(link('x')).outcome, 'refused');
  const first = requests.begin().state;
  const second = requests.begin().state;
  assert.notEqual(first, second);
  assert.equal(requests.evaluate(link(first)).outcome, 'refused');
  assert.equal(requests.evaluate(link(second, '&state=other')).outcome, 'refused');
  for (const other of ['cloudcli://auth/other?api_key=KEY', 'cloudcli://elsewhere/callback?api_key=KEY', 'https://auth/callback', 'x']) {
    assert.equal(requests.evaluate(other).outcome, 'ignored', other);
  }
  assert.equal(requests.evaluate(`cloudcli://auth/callback?state=${second}`).outcome, 'refused');
  assert.equal(requests.evaluate(`cloudcli://auth/callback?state=${second}&api_key=a%0d%0ab`).outcome, 'refused');

  assert.deepEqual(requests.evaluate(link(second, `&state=${second}`)), {
    outcome: 'accepted',
    account: { apiKey: 'KEY', email: 'a@b.test' },
  });
  assert.equal(requests.evaluate(link(second)).outcome, 'refused');

  const third = requests.begin().state;
  now += 10 * 60 * 1000 + 1;
  assert.equal(requests.evaluate(link(third)).outcome, 'refused');

  requests.begin();
  const unmatched = requests.evaluate(link(null, '%E2%80%AE%0A'));
  assert.equal(unmatched.outcome, 'unconfirmed');
  assert.equal(unmatched.account.email, 'a@b.test');
  assert.equal(requests.confirm(unmatched.request), true);
  assert.equal(requests.confirm(unmatched.request), false);

  requests.begin();
  const stale = requests.evaluate(link(null));
  requests.begin();
  assert.equal(requests.confirm(stale.request), false);
});

test('permissions are limited to the origin a tab was opened for', async () => {
  const asked = [];
  let answer = false;
  const targets = new Map();
  const policy = new PermissionPolicy({
    getTabTarget: (contents) => targets.get(contents) || null,
    ask: async (request) => {
      asked.push(request);
      return answer;
    },
  });
  const makePage = (kind, origin, url = `${origin}/`) => {
    const contents = { getURL: () => url };
    targets.set(contents, { kind, origin });
    return contents;
  };
  const details = (origin, isMainFrame = true) => ({ requestingUrl: `${origin}/page`, isMainFrame });

  const local = makePage('local', 'http://127.0.0.1:3001');
  assert.equal(await policy.request(local, 'media', details('http://127.0.0.1:3001')), true);
  assert.equal(await policy.request(local, 'clipboard-read', details('http://127.0.0.1:3002')), false);
  assert.equal(await policy.request(local, 'geolocation', details('http://127.0.0.1:3001')), false);
  assert.equal(await policy.request(local, 'media', details('http://127.0.0.1:3001', false)), false);
  assert.equal(await policy.request({ getURL: () => 'http://127.0.0.1:3001/' }, 'media', details('http://127.0.0.1:3001')), false);
  assert.equal(policy.check(null, 'notifications', 'http://127.0.0.1:3001', {}), false);

  const origin = 'https://a.cloudcli.ai';
  const remote = makePage('remote', origin);
  assert.equal(policy.check(remote, 'notifications', origin, details(origin)), true);
  assert.equal(policy.check(remote, 'media', origin, details(origin)), false);
  const [first, second] = await Promise.all([
    policy.request(remote, 'media', details(origin)),
    policy.request(remote, 'media', details(origin)),
  ]);
  assert.deepEqual([first, second, asked.length], [false, false, 1]);
  assert.equal(await policy.request(remote, 'media', details(origin)), false);
  assert.equal(asked.length, 1);

  answer = true;
  assert.equal(await policy.request(remote, 'clipboard-read', details(origin)), true);
  assert.equal(policy.check(remote, 'clipboard-read', origin, details(origin)), true);
  policy.reset();
  assert.equal(policy.check(remote, 'clipboard-read', origin, details(origin)), false);

  const moved = makePage('remote', origin, 'https://b.cloudcli.ai/');
  assert.equal(await policy.request(moved, 'notifications', details(origin)), false);
});
