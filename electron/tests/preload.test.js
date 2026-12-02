import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../preload.cjs', import.meta.url), 'utf8');

function loadPreload(url) {
  const exposed = {};
  const invoked = [];
  const listened = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
    ipcRenderer: {
      invoke: (channel, ...args) => { invoked.push([channel, ...args]); },
      on: (channel) => { listened.push(channel); },
      removeListener: () => {},
    },
  };
  vm.runInNewContext(source, { require: () => electron, window: { location: new URL(url) } });
  return { exposed, invoked, listened };
}

test('an environment page reads and follows only the notification state', () => {
  const { exposed, invoked, listened } = loadPreload('https://demo.cloudcli.ai/session');
  assert.deepEqual(Object.keys(exposed), ['cloudcliDesktopNotifications']);

  exposed.cloudcliDesktopNotifications.getState();
  exposed.cloudcliDesktopNotifications.onStateUpdated(() => {});
  assert.deepEqual(invoked, [['cloudcli-desktop:get-notification-state']]);
  assert.deepEqual(listened, ['cloudcli-desktop:notification-state-updated']);
});

test('other pages get no bridge, the launcher gets its own', () => {
  assert.deepEqual(Object.keys(loadPreload('https://example.com/').exposed), []);
  assert.deepEqual(Object.keys(loadPreload('https://cloudcli.ai.example.com/').exposed), []);
  assert.ok('cloudcliDesktop' in loadPreload('file:///app/launcher/index.html').exposed);
});
