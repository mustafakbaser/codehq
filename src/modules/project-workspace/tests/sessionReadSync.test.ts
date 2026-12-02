import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { ServerEvent } from '@/shared/types';

const unreadSessions = vi.fn();
const markSessionRead = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    unreadSessions: () => unreadSessions(),
    markSessionRead: (sessionId: string) => markSessionRead(sessionId),
  },
}));

const { useSessionReadSync } = await import('@/modules/project-workspace/hooks/useSessionReadSync');

const unreadResponse = (...sessionIds: string[]) => ({ ok: true, json: async () => ({ data: { sessionIds } }) });

const listeners = new Set<(event: ServerEvent) => void>();
const subscribe = (listener: (event: ServerEvent) => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const emit = (event: ServerEvent) => act(() => {
  for (const listener of listeners) listener(event);
});
const onUnreadSessions = vi.fn();

const renderSync = (initial: string | null) => renderHook(
  ({ viewedSessionId }) => useSessionReadSync({ viewedSessionId, subscribe, onUnreadSessions }),
  { initialProps: { viewedSessionId: initial } },
);
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const setVisibility = (state: DocumentVisibilityState) => act(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
});

beforeEach(() => {
  vi.useFakeTimers();
  listeners.clear();
  onUnreadSessions.mockReset();
  unreadSessions.mockReset().mockResolvedValue(unreadResponse());
  markSessionRead.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  setVisibility('visible');
  vi.useRealTimers();
});

test('loads the unread list, leaving out the session on screen, and again after a reconnect', async () => {
  unreadSessions.mockResolvedValue(unreadResponse('a', 'viewed', 'b'));
  renderSync('viewed');
  await settle();
  assert.deepEqual(onUnreadSessions.mock.calls, [[['a', 'b']]]);

  emit({ kind: 'websocket_reconnected' });
  await settle();
  assert.equal(onUnreadSessions.mock.calls.length, 2);
});

test('a response that predates a read does not bring the mark back', async () => {
  let answer: (value: unknown) => void = () => undefined;
  unreadSessions.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  const view = renderSync(null);

  view.rerender({ viewedSessionId: 'a' });
  view.rerender({ viewedSessionId: null });
  answer(unreadResponse('a', 'b'));
  await settle();
  assert.deepEqual(onUnreadSessions.mock.calls, [[['b']]]);
});

test('marks the open session at once, then at most once per burst of its events', () => {
  renderSync('a');
  assert.deepEqual(markSessionRead.mock.calls, [['a']]);

  for (let index = 0; index < 5; index += 1) emit({ kind: 'text', sessionId: 'a' });
  emit({ kind: 'text', sessionId: 'other' });
  act(() => { vi.advanceTimersByTime(1000); });
  assert.deepEqual(markSessionRead.mock.calls, [['a'], ['a']]);
});

test('leaving within the delay still records what was read', () => {
  const view = renderSync('a');
  emit({ kind: 'text', sessionId: 'a' });
  view.rerender({ viewedSessionId: 'b' });
  assert.deepEqual(markSessionRead.mock.calls, [['a'], ['a'], ['b']]);
});

test('activity in a hidden page is read only once the page is visible again', () => {
  renderSync('a');
  setVisibility('hidden');
  emit({ kind: 'text', sessionId: 'a' });
  act(() => { vi.advanceTimersByTime(5000); });
  assert.equal(markSessionRead.mock.calls.length, 1);

  setVisibility('visible');
  assert.equal(markSessionRead.mock.calls.length, 2);
});
