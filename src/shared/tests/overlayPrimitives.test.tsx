import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { ActionMenu, Dialog, DialogContent, DialogTitle, Tooltip } from '@/shared/ui';

/** The keyboard and naming behavior the overlay roles promise to assistive technology. */

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const openMenu = () => {
  render(
    <ActionMenu
      label="Options"
      items={[
        { key: 'a', label: 'Rename', onSelect: () => undefined },
        { key: 'b', label: 'Unavailable', disabled: true, onSelect: () => undefined },
        { key: 'c', label: 'Delete', onSelect: () => undefined },
      ]}
    />,
  );
  // detail 0 is how a keyboard activation arrives.
  fireEvent.click(screen.getByRole('button', { name: 'Options' }), { detail: 0 });
  return screen.getByRole('menu');
};
const focusedText = () => document.activeElement?.textContent;

test('arrow keys move through a menu, skip disabled items and wrap', () => {
  const menu = openMenu();
  assert.equal(focusedText(), 'Rename');
  fireEvent.keyDown(menu, { key: 'ArrowDown' });
  assert.equal(focusedText(), 'Delete');
  fireEvent.keyDown(menu, { key: 'ArrowDown' });
  assert.equal(focusedText(), 'Rename');
  fireEvent.keyDown(menu, { key: 'ArrowUp' });
  assert.equal(focusedText(), 'Delete');
  fireEvent.keyDown(menu, { key: 'Home' });
  assert.equal(focusedText(), 'Rename');
});

test('a dialog is named by its title', () => {
  render(<Dialog open><DialogContent><DialogTitle>Delete session</DialogTitle></DialogContent></Dialog>);
  assert.ok(screen.getByRole('dialog', { name: 'Delete session' }));
});

test('the next tooltip opens without the delay while moving along a toolbar', () => {
  render(
    <>
      <Tooltip content="First"><button type="button">one</button></Tooltip>
      <Tooltip content="Second"><button type="button">two</button></Tooltip>
    </>,
  );
  const [first, second] = ['one', 'two'].map((name) => screen.getByText(name).parentElement as HTMLElement);

  act(() => { vi.advanceTimersByTime(5000); });
  fireEvent.mouseEnter(first);
  act(() => { vi.advanceTimersByTime(100); });
  assert.equal(screen.queryByRole('tooltip'), null, 'the first one waits');
  act(() => { vi.advanceTimersByTime(300); });
  assert.ok(screen.getByText('First'));

  fireEvent.mouseLeave(first);
  fireEvent.mouseEnter(second);
  act(() => { vi.advanceTimersByTime(0); });
  assert.ok(screen.getByText('Second'));
});
