import assert from 'node:assert/strict';
import test from 'node:test';

import { createRequestOriginPolicy } from '../request-origin.service.js';

const production = createRequestOriginPolicy({ devServerPort: null });

test('pages of this server and clients without an Origin may call, other sites may not', () => {
  const allowed: Array<[string | undefined, string]> = [
    [undefined, 'code.example.com'],
    ['http://localhost:3001', 'localhost:3001'],
    ['http://192.168.1.5:3001', '192.168.1.5:3001'],
    ['http://[::1]:3001', '[::1]:3001'],
    // TLS ends at a proxy that passes Host on, with or without the default port.
    ['https://code.example.com', 'code.example.com'],
    ['https://code.example.com', 'code.example.com:443'],
    ['https://Code.Example.com', 'code.example.com'],
  ];
  for (const [origin, host] of allowed) {
    assert.equal(production.isOriginAllowed({ origin, host }), true, `${origin} -> ${host}`);
  }

  const refused: Array<[string, string | undefined]> = [
    ['https://foreign.example', 'localhost:3001'],
    ['http://localhost:5173', 'localhost:3001'],
    ['http://localhost:3001.foreign.example', 'localhost:3001'],
    ['null', 'localhost:3001'],
    ['', 'localhost:3001'],
    ['file://localhost:3001', 'localhost:3001'],
    ['http://localhost:3001', undefined],
    ['http://localhost:3001', 'not a host'],
  ];
  for (const [origin, host] of refused) {
    assert.equal(production.isOriginAllowed({ origin, host }), false, `${origin} -> ${host}`);
  }
});

test('a forwarded host does not widen the check', () => {
  assert.equal(
    production.isOriginAllowed({
      origin: 'https://foreign.example', host: 'localhost:3001', 'x-forwarded-host': 'foreign.example',
    }),
    false,
  );
});

test('listed origins may call and may create the first account', () => {
  const policy = createRequestOriginPolicy({
    devServerPort: null,
    allowedOrigins: ' https://code.example.com/ , not-an-origin',
    allowedHosts: 'box.example.net',
  });
  const headers = { origin: 'https://code.example.com', host: '127.0.0.1:3001' };
  assert.equal(policy.isOriginAllowed(headers), true);
  assert.equal(policy.isOriginAllowed({ ...headers, origin: 'http://code.example.com' }), false);
  assert.equal(policy.isSetupAllowed(headers), true);
  assert.equal(policy.isSetupAllowed({ host: 'box.example.net:3001' }), true);
});

test('from source, only this machine\'s own addresses count as the dev server', () => {
  const policy = createRequestOriginPolicy({
    devServerPort: '5173',
    listLocalAddresses: () => ['192.168.1.5'],
  });
  // What the Vite proxy sends for /api.
  const host = '127.0.0.1:3001';
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://192.168.1.5:5173']) {
    assert.equal(policy.isOriginAllowed({ origin, host }), true, origin);
  }
  for (const origin of ['http://198.51.100.7:5173', 'http://rebound.example:5173', 'http://localhost:8080']) {
    assert.equal(policy.isOriginAllowed({ origin, host }), false, origin);
  }
  assert.equal(policy.isSetupAllowed({ origin: 'http://localhost:5173', host }), true);
});

test('the first account needs an address no other site can point here', () => {
  for (const host of ['localhost:3001', '127.0.0.1:3001', '192.168.1.5:3001', '[fd00::5]:3001', 'app.localhost']) {
    assert.equal(production.isSetupAllowed({ host }), true, host);
    assert.equal(production.isSetupAllowed({ host, origin: `http://${host}` }), true, host);
  }
  for (const host of ['rebound.example:3001', 'localhost.rebound.example', '127.0.0.1.rebound.example', '', undefined]) {
    assert.equal(production.isSetupAllowed({ host, origin: `http://${host}` }), false, String(host));
  }
  // A proxy that replaces Host does not hide the name the page was opened with.
  assert.equal(production.isSetupAllowed({ host: '127.0.0.1:3001', origin: 'http://rebound.example' }), false);
});
