import assert from 'node:assert/strict';

import { describe, test, vi } from 'vitest';

import {
  createMarkupHistory,
  cropFromDrag,
  drawMark,
  isDeliberateMark,
  isEditableImage,
  markupReducer,
  renderMarkup,
  toImagePoint,
} from '@/modules/chat/utils/imageMarkup';
import type { Mark } from '@/shared/types';

const VIEW = { x: 0, y: 0, width: 1000, height: 500 };
const redaction: Mark = { tool: 'redact', color: '#ef4444', points: [{ x: 299.2, y: 199.6 }, { x: 100.7, y: 50.1 }] };

describe('history', () => {
  test('undo and redo walk the confirmed edits, and a new edit drops the redone future', () => {
    const start = createMarkupHistory(1000, 500);
    const one = markupReducer(start, { type: 'apply', markup: { ...start.present, marks: [redaction] } });
    const undone = markupReducer(one, { type: 'undo' });
    assert.deepEqual(undone.present, start.present);
    assert.deepEqual(markupReducer(undone, { type: 'redo' }).present.marks, [redaction]);

    const replaced = markupReducer(undone, { type: 'apply', markup: { ...start.present, crop: { x: 0, y: 0, width: 50, height: 50 } } });
    assert.equal(markupReducer(replaced, { type: 'redo' }), replaced);
  });

  test('there is nothing to undo before the first edit', () => {
    const start = createMarkupHistory(10, 10);
    assert.equal(markupReducer(start, { type: 'undo' }), start);
  });
});

describe('geometry', () => {
  test('a pointer maps through the display scale and the crop offset, clamped to the image', () => {
    const bounds = { x: 100, y: 40, width: 500, height: 250 };
    assert.deepEqual(toImagePoint({ x: 350, y: 165 }, bounds, VIEW), { x: 500, y: 250 });
    assert.deepEqual(toImagePoint({ x: 350, y: 165 }, bounds, { x: 200, y: 100, width: 100, height: 50 }), { x: 250, y: 125 });
    assert.deepEqual(toImagePoint({ x: -999, y: 999 }, bounds, VIEW), { x: 0, y: 500 });
  });

  test('a crop is whole pixels in either drag direction, and a tap is not a crop', () => {
    assert.deepEqual(cropFromDrag({ x: 310.7, y: 210.2 }, { x: 10.4, y: 20.9 }), { x: 10, y: 20, width: 300, height: 190 });
    assert.equal(cropFromDrag({ x: 10, y: 10 }, { x: 15, y: 400 }), null);
  });

  test('a tap leaves no mark; a pen stroke that ends where it began does', () => {
    const at = (x: number, y: number) => ({ x, y });
    assert.equal(isDeliberateMark({ tool: 'box', color: '', points: [at(5, 5), at(8, 8)] }, VIEW), false);
    assert.equal(isDeliberateMark({ tool: 'pen', color: '', points: [at(5, 5), at(90, 5), at(5, 5)] }, VIEW), true);
  });
});

test('only formats that survive re-encoding are editable', () => {
  const file = (type: string) => new File([''], 'image', { type });
  assert.equal(isEditableImage(file('image/png')), true);
  assert.equal(isEditableImage(file('image/gif')), false);
  assert.equal(isEditableImage(file('image/svg+xml')), false);
});

describe('drawing', () => {
  const fakeContext = () => ({
    fillStyle: '', strokeStyle: '', lineWidth: 0, lineCap: '', lineJoin: '',
    fillRect: vi.fn(), translate: vi.fn(), drawImage: vi.fn(),
    beginPath: vi.fn(), rect: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
  });

  test('a redaction is opaque black whatever color is selected, and covers whole pixels', () => {
    const context = fakeContext();
    drawMark(context as unknown as CanvasRenderingContext2D, redaction, VIEW);
    assert.equal(context.fillStyle, '#000000');
    assert.deepEqual(context.fillRect.mock.calls, [[100, 50, 200, 150]]);
  });

  test('a cropped render has the crop size and draws the image shifted behind the marks', () => {
    const context = fakeContext();
    const canvas = { width: 0, height: 0, getContext: () => context } as unknown as HTMLCanvasElement;
    const crop = { x: 100, y: 50, width: 400, height: 300 };
    renderMarkup(canvas, {} as CanvasImageSource, { crop, marks: [redaction] }, crop);

    assert.deepEqual([canvas.width, canvas.height], [400, 300]);
    assert.deepEqual(context.translate.mock.calls, [[-100, -50]]);
    assert.ok(context.drawImage.mock.invocationCallOrder[0] < context.fillRect.mock.invocationCallOrder[0]);
  });
});
