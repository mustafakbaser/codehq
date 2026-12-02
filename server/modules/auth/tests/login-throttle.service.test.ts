import assert from 'node:assert/strict';
import test from 'node:test';

import { createLoginThrottle, readLoginAddress } from '../login-throttle.service.js';

const MINUTE = 60_000;

function createFixture() {
  const clock = { time: 1_000_000 };
  return { clock, throttle: createLoginThrottle(() => clock.time) };
}

test('attempts sent at once are limited before their outcome is known', () => {
  const { throttle } = createFixture();
  const waits = Array.from({ length: 100 }, () => throttle.begin('192.0.2.1'));
  assert.equal(waits.filter((wait) => wait === 0).length, 5);
});

test('waits grow to a minute, end by themselves and are forgotten', () => {
  const { clock, throttle } = createFixture();
  let longest = 0;
  for (let index = 0; index < 40; index += 1) {
    const wait = throttle.begin('192.0.2.1');
    longest = Math.max(longest, wait);
    clock.time += wait;
  }
  assert.equal(longest, MINUTE);

  clock.time += 16 * MINUTE;
  assert.deepEqual(Array.from({ length: 5 }, () => throttle.begin('192.0.2.1')), [0, 0, 0, 0, 0]);
});

test('one address does not slow another, and signing in clears the count', () => {
  const { throttle } = createFixture();
  for (let index = 0; index < 10; index += 1) throttle.begin('192.0.2.1');
  assert.equal(throttle.begin('192.0.2.2'), 0);

  for (let index = 0; index < 4; index += 1) {
    assert.equal(throttle.begin('192.0.2.3'), 0);
  }
  throttle.succeed('192.0.2.3');
  assert.equal(throttle.begin('192.0.2.3'), 0);
  assert.equal(throttle.begin('192.0.2.3'), 0);
});

test('a flood from many addresses slows new ones by seconds, not an address that signed in before', () => {
  const { throttle } = createFixture();
  throttle.begin('198.51.100.1');
  throttle.succeed('198.51.100.1');
  for (let index = 0; index < 5_000; index += 1) {
    throttle.begin(`203.0.${index >> 8}.${index & 255}`);
  }
  const wait = throttle.begin('192.0.2.9');
  assert.ok(wait > 0 && wait <= 5_000, String(wait));
  assert.equal(throttle.begin('198.51.100.1'), 0);
});

test('callers are told apart by address, /64 network and the local proxy\'s entry', () => {
  assert.equal(readLoginAddress('::ffff:192.0.2.1', undefined), '192.0.2.1');
  assert.equal(readLoginAddress('2001:db8:1:2:3:4:5:6', undefined), readLoginAddress('2001:db8:1:2::9', undefined));
  assert.notEqual(readLoginAddress('2001:db8:1:2::9', undefined), readLoginAddress('2001:db8:1:3::9', undefined));
  assert.equal(readLoginAddress('127.0.0.1', '203.0.113.9, 198.51.100.7'), '198.51.100.7');
  assert.equal(readLoginAddress('::ffff:127.0.0.1', 'garbage'), '127.0.0.1');
  // Not behind a local proxy: the header is the caller's own.
  assert.equal(readLoginAddress('192.0.2.1', '198.51.100.7'), '192.0.2.1');
});
