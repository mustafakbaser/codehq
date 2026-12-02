import { useEffect, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { Crop, Loader2, MoveUpRight, Pencil, Redo2, Square, SquareDashedBottom, Undo2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  createMarkupHistory,
  cropFromDrag,
  drawMark,
  exportMarkup,
  isDeliberateMark,
  markupReducer,
  rectBetween,
  renderMarkup,
  toImagePoint,
} from '@/modules/chat/utils/imageMarkup';
import { MAX_CHAT_ATTACHMENT_SIZE_BYTES } from '@/shared/constants';
import type { Mark, MarkTool, MarkupPoint } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';

type EditorTool = MarkTool | 'crop';

type ImageMarkupDialogProps = {
  file: File;
  onClose: () => void;
  onSave: (file: File) => void;
};

const TOOLS: Array<{ tool: EditorTool; icon: LucideIcon }> = [
  { tool: 'redact', icon: SquareDashedBottom },
  { tool: 'box', icon: Square },
  { tool: 'arrow', icon: MoveUpRight },
  { tool: 'pen', icon: Pencil },
  { tool: 'crop', icon: Crop },
];

const COLORS = [
  { name: 'red', value: '#ef4444' },
  { name: 'amber', value: '#f59e0b' },
  { name: 'green', value: '#22c55e' },
  { name: 'blue', value: '#3b82f6' },
] as const;

/** The editing surface, mounted once the image has decoded and its size is known. */
function MarkupEditor({ file, image, onClose, onSave }: ImageMarkupDialogProps & { image: HTMLImageElement }) {
  const { t } = useTranslation('chat');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // Every confirmed edit, so each one can be undone and redone.
  const [history, dispatch] = useReducer(
    markupReducer,
    image,
    (source) => createMarkupHistory(source.naturalWidth, source.naturalHeight),
  );
  // What the next drag on the image does.
  const [tool, setTool] = useState<EditorTool>('redact');
  // The color of the next box, arrow or pen mark.
  const [color, setColor] = useState<string>(COLORS[0].value);
  // The drag in progress, drawn over the confirmed edits until it is released.
  const [drag, setDrag] = useState<MarkupPoint[] | null>(null);
  // Blocks a second save while the file is being encoded.
  const [isSaving, setIsSaving] = useState(false);
  // Why the last save failed, shown until the next attempt.
  const [errorKey, setErrorKey] = useState<'failed' | 'tooLarge' | null>(null);

  const markup = history.present;
  // Cropping needs the whole image to choose from; every other tool works on the result.
  const view = tool === 'crop'
    ? { x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight }
    : markup.crop;

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas && renderMarkup(canvas, image, markup, view);
    if (!context) return;

    if (tool !== 'crop') {
      if (drag) drawMark(context, { tool, color, points: drag }, markup.crop);
      return;
    }

    const crop = drag ? rectBetween(drag[0], drag[drag.length - 1]) : markup.crop;
    context.fillStyle = 'rgb(0 0 0 / 0.6)';
    context.beginPath();
    context.rect(view.x, view.y, view.width, view.height);
    context.rect(crop.x, crop.y, crop.width, crop.height);
    context.fill('evenodd');
  });

  const readPoint = (event: PointerEvent<HTMLCanvasElement>): MarkupPoint => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return toImagePoint(
      { x: event.clientX, y: event.clientY },
      { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height },
      view,
    );
  };

  const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = readPoint(event);
    setDrag([point, point]);
  };

  const handlePointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!drag || !event.isPrimary) return;
    const point = readPoint(event);
    setDrag(tool === 'pen' ? [...drag, point] : [drag[0], point]);
  };

  const handlePointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!drag || !event.isPrimary) return;
    setDrag(null);
    if (tool === 'crop') {
      const crop = cropFromDrag(drag[0], drag[drag.length - 1]);
      if (crop) dispatch({ type: 'apply', markup: { ...markup, crop } });
      return;
    }
    const mark: Mark = { tool, color, points: drag };
    if (isDeliberateMark(mark, view)) {
      dispatch({ type: 'apply', markup: { ...markup, marks: [...markup.marks, mark] } });
    }
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return;
    event.preventDefault();
    dispatch({ type: event.shiftKey ? 'redo' : 'undo' });
  };

  const handleSave = async () => {
    if (history.past.length === 0) {
      onClose();
      return;
    }
    setIsSaving(true);
    setErrorKey(null);
    try {
      const edited = await exportMarkup(file, image, markup);
      if (edited.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
        setErrorKey('tooLarge');
      } else {
        onSave(edited);
      }
    } catch (error) {
      console.error('Failed to export the edited image:', error);
      setErrorKey('failed');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    // Undo and redo work wherever focus is inside the editor.
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleKeyDown}>
      <div className="flex flex-shrink-0 items-center gap-1 border-b border-border px-2 py-2 sm:px-3">
        <Button variant="ghost" className="h-11 sm:h-9" onClick={onClose}>{t('imageMarkup.cancel')}</Button>
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="icon"
          className="h-11 w-11 sm:h-9 sm:w-9"
          disabled={history.past.length === 0}
          onClick={() => dispatch({ type: 'undo' })}
          aria-label={t('imageMarkup.undo')}
          title={t('imageMarkup.undo')}
        >
          <Undo2 className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-11 w-11 sm:h-9 sm:w-9"
          disabled={history.future.length === 0}
          onClick={() => dispatch({ type: 'redo' })}
          aria-label={t('imageMarkup.redo')}
          title={t('imageMarkup.redo')}
        >
          <Redo2 className="h-4 w-4" />
        </Button>
        <Button className="ml-1 h-11 sm:h-9" disabled={isSaving} onClick={() => void handleSave()}>
          {isSaving && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('imageMarkup.save')}
        </Button>
      </div>

      {/* The canvas is absolutely placed so a large image can never grow the dialog. */}
      <div className="relative min-h-0 flex-1 bg-muted/40">
        <div className="absolute inset-3 flex items-center justify-center sm:inset-5">
          <canvas
            ref={canvasRef}
            role="img"
            aria-label={t('imageMarkup.canvas', { name: file.name })}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={() => setDrag(null)}
            className="max-h-full max-w-full cursor-crosshair touch-none rounded-md shadow-lg"
          />
        </div>
      </div>

      <div className="flex flex-shrink-0 flex-col items-center gap-1 border-t border-border px-2 pb-safe-area-inset-bottom pt-2">
        <p role="status" className={cn('min-h-5 text-center text-xs', errorKey ? 'text-destructive' : 'text-muted-foreground')}>
          {t(errorKey ? `imageMarkup.errors.${errorKey}` : `imageMarkup.hints.${tool}`)}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-x-3 pb-2">
          <div role="group" aria-label={t('imageMarkup.toolsLabel')} className="flex">
            {TOOLS.map(({ tool: option, icon: Icon }) => (
              <button
                key={option}
                type="button"
                aria-pressed={tool === option}
                onClick={() => setTool(option)}
                className={cn(
                  'flex h-14 w-16 flex-col items-center justify-center gap-1 rounded-lg text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  tool === option
                    ? 'bg-primary/10 font-medium text-primary'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <Icon className={cn('h-5 w-5', option === 'redact' && 'fill-current')} aria-hidden="true" />
                {t(`imageMarkup.tools.${option}`)}
              </button>
            ))}
          </div>
          <div
            role="group"
            aria-label={t('imageMarkup.colorsLabel')}
            className={cn('flex', (tool === 'crop' || tool === 'redact') && 'invisible')}
          >
            {COLORS.map(({ name, value }) => (
              <button
                key={name}
                type="button"
                aria-pressed={color === value}
                aria-label={t(`imageMarkup.colors.${name}`)}
                title={t(`imageMarkup.colors.${name}`)}
                onClick={() => setColor(value)}
                className="grid h-11 w-11 place-items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  className={cn(
                    'h-6 w-6 rounded-full',
                    color === value && 'ring-2 ring-foreground ring-offset-2 ring-offset-popover',
                  )}
                  style={{ backgroundColor: value }}
                />
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Opened by chat's ComposerAttachment to crop, annotate or redact an image before it is sent. */
export default function ImageMarkupDialog({ file, onClose, onSave }: ImageMarkupDialogProps) {
  const { t } = useTranslation('chat');
  // The decoded image; the editor needs its real size before it can start.
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  // A file that claims to be an image but does not decode.
  const [hasFailed, setHasFailed] = useState(false);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    const element = new Image();
    let isCurrent = true;
    element.onload = () => { if (isCurrent) setImage(element); };
    element.onerror = () => { if (isCurrent) setHasFailed(true); };
    element.src = url;
    return () => {
      isCurrent = false;
      URL.revokeObjectURL(url);
    };
  }, [file]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        wrapperClassName="z-[100]"
        className="flex h-dvh max-h-none w-full max-w-none flex-col overflow-hidden rounded-none border-0 sm:h-[min(90dvh,56rem)] sm:w-[min(94vw,72rem)] sm:rounded-xl sm:border"
      >
        <DialogTitle>{t('imageMarkup.title')}</DialogTitle>
        {image ? (
          <MarkupEditor file={file} image={image} onClose={onClose} onSave={onSave} />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
            {hasFailed
              ? <p role="alert">{t('imageMarkup.errors.unreadable')}</p>
              : <Loader2 className="h-5 w-5 animate-spin" />}
            <Button variant="ghost" onClick={onClose}>{t('imageMarkup.cancel')}</Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
