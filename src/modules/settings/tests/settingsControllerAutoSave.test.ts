import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

const saveNotificationPreferences = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    settings: {
      notificationPreferences: async () => ({
        ok: true,
        json: async () => ({ success: true, preferences: { events: { stop: false } } }),
      }),
      saveNotificationPreferences: (value: unknown) => saveNotificationPreferences(value),
    },
    user: { preferences: async () => new Response('{}'), savePreferences: async () => new Response('{}') },
  },
}));

vi.mock('@/shared/context/ThemeContext', () => {
  const theme = { isDarkMode: false, toggleDarkMode: () => undefined };
  return { useTheme: () => theme };
});

vi.mock('@/modules/provider-auth', () => {
  const authStatus = {
    providerAuthStatus: {},
    checkProviderAuthStatus: () => Promise.resolve({ authenticated: false }),
    refreshProviderAuthStatuses: () => Promise.resolve(),
  };
  return { useProviderAuthStatus: () => authStatus };
});

const { useSettingsController } = await import('@/modules/settings/hooks/useSettingsController');

const wait = (milliseconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });

beforeEach(() => {
  vi.useFakeTimers();
  saveNotificationPreferences.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => { vi.useRealTimers(); });

/** Opening the dialog used to write the loaded values back and announce "saved". */
test('opening settings saves nothing; an edit is saved once and announced', async () => {
  const { result } = renderHook(() => useSettingsController({ isOpen: true, initialTab: 'agents' }));
  await wait(2000);
  assert.equal(result.current.notificationPreferences.events.stop, false, 'the stored value was loaded');
  assert.equal(saveNotificationPreferences.mock.calls.length, 0);
  assert.equal(result.current.saveStatus, null);

  act(() => result.current.setProjectSortOrder('date'));
  await wait(600);
  assert.equal(saveNotificationPreferences.mock.calls.length, 1);
  assert.equal(result.current.saveStatus, 'success');
  await wait(3000);
  assert.equal(saveNotificationPreferences.mock.calls.length, 1);
});

test('a failed save is reported', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  saveNotificationPreferences.mockResolvedValue({ ok: false });
  const { result } = renderHook(() => useSettingsController({ isOpen: true, initialTab: 'agents' }));
  await wait(2000);
  // The preference store outlives a test, so edit away from whatever it holds.
  act(() => result.current.setProjectSortOrder(result.current.projectSortOrder === 'date' ? 'name' : 'date'));
  await wait(600);
  assert.equal(result.current.saveStatus, 'error');
});
