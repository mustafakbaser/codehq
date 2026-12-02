import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const launcherDirectory = path.resolve(import.meta.dirname, '..', 'launcher');

/** Loads the launcher script without a browser, up to the point where it would render. */
function loadLauncher() {
  const window = { location: { href: 'file:///app/electron/launcher/index.html', search: '' } };
  vm.runInNewContext(fs.readFileSync(path.join(launcherDirectory, 'launcher.js'), 'utf8'), {
    window,
    document: { readyState: 'loading', addEventListener() {} },
    URL,
    URLSearchParams,
    setTimeout,
  });
  return window.CC;
}

test('environment values are shown as text', () => {
  const CC = loadLauncher();
  const markup = '"><img src=x onerror=alert(1)>\'';
  CC.ui.section = 'cloud';
  const html = CC._reg.renderBody({
    account: { connected: true },
    environments: [
      { id: markup, name: markup, subdomain: markup, access_url: markup, status: markup, region: markup, agent: markup },
      { id: 'a', name: 'a', status: 'constructor' },
      { id: 'b', name: 'b', status: 'running' },
    ],
  });
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('data-cc-env="b"'), true);
  assert.equal(html.includes('Running'), true);
  assert.equal(html.includes('undefined'), false);
});

test('the launcher document runs its own script only', () => {
  const html = fs.readFileSync(path.join(launcherDirectory, 'index.html'), 'utf8');
  const policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /script-src 'self'(;|$)/);
  assert.equal(policy.includes('connect-src'), false);
  assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false);
  assert.equal(/\son\w+=/.test(html), false);
});
