import assert from 'node:assert/strict';

import { test } from 'vitest';
import { oneDark, oneLight } from 'react-syntax-highlighter/dist/esm/styles/prism';

import { withReadableTokens } from '@/shared/syntaxHighlighter';

type Rgb = [number, number, number];

const fromHsl = (hue: number, saturation: number, lightness: number): Rgb => {
  const s = saturation / 100;
  const l = lightness / 100;
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4)];
};
const luminance = (rgb: Rgb) => {
  const [r, g, b] = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: Rgb, b: Rgb) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};

const cases = [
  ['light', oneLight, [0xf1, 0xf0, 0xec]],
  ['dark', oneDark, [0x28, 0x2c, 0x34]],
] as const;

for (const [name, theme, surface] of cases) {
  test(`every ${name} token color reaches 4.5:1 on its surface`, () => {
    const background = surface.map((c) => c / 255) as Rgb;
    for (const [selector, rule] of Object.entries(withReadableTokens(theme))) {
      const match = /^hsl\((\d+), (\d+)%, (\d+)%\)$/.exec(String(rule.color));
      if (!match) continue;
      const ratio = contrast(fromHsl(Number(match[1]), Number(match[2]), Number(match[3])), background);
      assert.ok(ratio >= 4.5, `${selector}: ${ratio.toFixed(2)}`);
    }
  });
}
