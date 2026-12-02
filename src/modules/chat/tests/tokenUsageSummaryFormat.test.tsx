import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { describe, it, vi } from 'vitest';

import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const shownCount = (used: number) => {
  const { getByRole, unmount } = render(<TokenUsageSummary usage={{ used }} />);
  const text = getByRole('button').textContent;
  unmount();
  return text?.replace('chat:misc.tokensLabel', '');
};

describe('TokenUsageSummary count', () => {
  it('carries a count that rounds up into the next unit', () => {
    assert.equal(shownCount(9_949), '9.9K');
    assert.equal(shownCount(9_960), '10K');
    assert.equal(shownCount(376_000), '376K');
    assert.equal(shownCount(999_499), '999K');
    assert.equal(shownCount(999_600), '1.0M');
    assert.equal(shownCount(9_960_000), '10M');
  });
});

describe('TokenUsageSummary context gauge', () => {
  const gaugeFor = (usage: Record<string, unknown>) => {
    const { queryByTestId, getByRole, unmount } = render(<TokenUsageSummary usage={usage} />);
    const shown = { gauge: queryByTestId('context-gauge') !== null, text: getByRole('button').textContent };
    unmount();
    return shown;
  };

  it('shows how full the window is once the provider reported it', () => {
    assert.deepEqual(gaugeFor({ used: 50_000, total: 200_000, contextWindow: 200_000 }), { gauge: true, text: '50K25%' });
    assert.equal(gaugeFor({ used: 260_000, contextWindow: 200_000 }).text, '260K100%');
  });

  it('claims nothing from a total that may be a default or a cumulative count', () => {
    assert.equal(gaugeFor({ used: 150_000, total: 160_000 }).gauge, false);
    assert.equal(gaugeFor({ used: 0, contextWindow: 200_000 }).gauge, false);
  });
});
