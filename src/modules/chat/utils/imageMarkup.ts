import type { Mark, MarkupPoint } from '@/shared/types';

/**
 * Geometry, drawing and history of the image markup editor, kept free of React
 * so they can be tested without a canvas. Every coordinate is in image pixels.
 */

type MarkupRect = { x: number; y: number; width: number; height: number };
type Markup = { crop: MarkupRect; marks: Mark[] };

type MarkupHistory = { past: Markup[]; present: Markup; future: Markup[] };
type MarkupAction = { type: 'apply'; markup: Markup } | { type: 'undo' } | { type: 'redo' };

/** Formats the editor can write back without losing animation or vector data. */
const EDITABLE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** Opaque on purpose: blurred or pixelated text can be recovered, covered text cannot. */
const REDACTION_COLOR = '#000000';

/** Smaller drags are taps, and a crop this small is never meant. */
const MIN_MARK_FRACTION = 0.01;
const MIN_CROP_PIXELS = 24;

export const isEditableImage = (file: File): boolean => EDITABLE_TYPES.has(file.type);

export const createMarkupHistory = (width: number, height: number): MarkupHistory => ({
  past: [],
  present: { crop: { x: 0, y: 0, width, height }, marks: [] },
  future: [],
});

export function markupReducer(history: MarkupHistory, action: MarkupAction): MarkupHistory {
  const { past, present, future } = history;
  switch (action.type) {
    case 'apply':
      return { past: [...past, present], present: action.markup, future: [] };
    case 'undo':
      return past.length === 0
        ? history
        : { past: past.slice(0, -1), present: past[past.length - 1], future: [present, ...future] };
    case 'redo':
      return future.length === 0
        ? history
        : { past: [...past, present], present: future[0], future: future.slice(1) };
  }
}

export const rectBetween = (from: MarkupPoint, to: MarkupPoint): MarkupRect => ({
  x: Math.min(from.x, to.x),
  y: Math.min(from.y, to.y),
  width: Math.abs(to.x - from.x),
  height: Math.abs(to.y - from.y),
});

/** Maps a pointer position on the displayed canvas to a point of the image, kept inside the shown area. */
export function toImagePoint(
  pointer: MarkupPoint,
  canvasBounds: MarkupRect,
  view: MarkupRect,
): MarkupPoint {
  const ratio = (value: number, start: number, length: number) => (
    length > 0 ? Math.min(1, Math.max(0, (value - start) / length)) : 0
  );
  return {
    x: view.x + ratio(pointer.x, canvasBounds.x, canvasBounds.width) * view.width,
    y: view.y + ratio(pointer.y, canvasBounds.y, canvasBounds.height) * view.height,
  };
}

/** Whole pixels, so the exported canvas has no transparent seam. Null when the drag was too small to mean a crop. */
export function cropFromDrag(from: MarkupPoint, to: MarkupPoint): MarkupRect | null {
  const { x, y, width, height } = rectBetween(from, to);
  if (width < MIN_CROP_PIXELS || height < MIN_CROP_PIXELS) {
    return null;
  }
  const left = Math.floor(x);
  const top = Math.floor(y);
  return { x: left, y: top, width: Math.floor(x + width) - left, height: Math.floor(y + height) - top };
}

/** Whether a drawn mark is large enough to be deliberate, relative to the area it was drawn on. */
export function isDeliberateMark(mark: Mark, view: MarkupRect): boolean {
  const reach = Math.max(view.width, view.height) * MIN_MARK_FRACTION;
  const [first] = mark.points;
  return mark.points.some((point) => Math.hypot(point.x - first.x, point.y - first.y) >= reach);
}

/** Line width that stays visible on a photo without covering a small screenshot. */
const strokeWidthFor = (view: MarkupRect) => Math.max(3, Math.round(Math.max(view.width, view.height) / 180));

export function drawMark(context: CanvasRenderingContext2D, mark: Mark, view: MarkupRect): void {
  const first = mark.points[0];
  const last = mark.points[mark.points.length - 1];
  if (!first) {
    return;
  }

  if (mark.tool === 'redact') {
    const { x, y, width, height } = rectBetween(first, last);
    // Out to whole pixels: a fractional edge would be blended, not covered.
    const left = Math.floor(x);
    const top = Math.floor(y);
    context.fillStyle = REDACTION_COLOR;
    context.fillRect(left, top, Math.ceil(x + width) - left, Math.ceil(y + height) - top);
    return;
  }

  const lineWidth = strokeWidthFor(view);
  context.strokeStyle = mark.color;
  context.lineWidth = lineWidth;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.beginPath();
  if (mark.tool === 'box') {
    const { x, y, width, height } = rectBetween(first, last);
    context.rect(x, y, width, height);
  } else {
    context.moveTo(first.x, first.y);
    for (const point of mark.points.slice(1)) {
      context.lineTo(point.x, point.y);
    }
  }
  if (mark.tool === 'arrow') {
    const direction = Math.atan2(last.y - first.y, last.x - first.x);
    const headLength = Math.min(lineWidth * 5, Math.hypot(last.x - first.x, last.y - first.y) / 2);
    for (const spread of [-Math.PI / 7, Math.PI / 7]) {
      context.moveTo(last.x, last.y);
      context.lineTo(
        last.x - headLength * Math.cos(direction + spread),
        last.y - headLength * Math.sin(direction + spread),
      );
    }
  }
  context.stroke();
}

/**
 * Draws the part of the marked-up image inside `view` onto the canvas, at image
 * resolution. The editor's preview and the exported file share it, so what was
 * seen is what is sent.
 */
export function renderMarkup(
  canvas: HTMLCanvasElement,
  image: CanvasImageSource,
  markup: Markup,
  view: MarkupRect,
): CanvasRenderingContext2D | null {
  canvas.width = view.width;
  canvas.height = view.height;
  const context = canvas.getContext('2d');
  if (!context) {
    return null;
  }
  context.translate(-view.x, -view.y);
  context.drawImage(image, 0, 0);
  for (const mark of markup.marks) {
    drawMark(context, mark, markup.crop);
  }
  return context;
}

/**
 * Flattens the markup into a new file of the same format. Re-encoding removes
 * the pixels under redactions and outside the crop, and any embedded metadata
 * such as the location a photo was taken.
 */
export function exportMarkup(file: File, image: CanvasImageSource, markup: Markup): Promise<File> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    if (!renderMarkup(canvas, image, markup, markup.crop)) {
      reject(new Error('The canvas is not available.'));
      return;
    }
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('The image could not be encoded.'));
        return;
      }
      // A browser that cannot write the requested format writes PNG instead.
      const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type.replace('image/', '');
      const name = blob.type === file.type
        ? file.name
        : `${file.name.replace(/\.[^.]+$/, '')}.${extension}`;
      resolve(new File([blob], name, { type: blob.type }));
    }, file.type, 0.92);
  });
}
