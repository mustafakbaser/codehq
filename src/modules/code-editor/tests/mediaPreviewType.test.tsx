import assert from 'node:assert/strict';

import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { PreviewKind } from '@/shared/types';

/**
 * A blob URL inherits the app's origin, so its type must come from the file
 * name the preview was chosen by. A repository can make the server answer with
 * any type and any bytes for that name.
 */
const readFileBlob = vi.fn();
vi.mock('@/shared/api', () => ({ api: { readFileBlob } }));

const { default: CodeEditorMediaPreview } = await import('@/modules/code-editor/CodeEditorMediaPreview');

let createdBlobs: Blob[];

beforeEach(() => {
  createdBlobs = [];
  URL.createObjectURL = vi.fn((blob: Blob) => {
    createdBlobs.push(blob);
    return `blob:test/${createdBlobs.length}`;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn();
});

const renderPreview = (name: string, kind: PreviewKind, serverType: string, body = '<script></script>') => {
  readFileBlob.mockResolvedValue({
    ok: true,
    status: 200,
    blob: async () => new Blob([body], { type: serverType }),
  });
  render(
    <CodeEditorMediaPreview
      file={{ name, path: `/repo/${name}`, projectId: 'p1' }}
      kind={kind}
      projectId="p1"
      isSidebar
      isFullscreen={false}
      onClose={() => undefined}
      onToggleFullscreen={() => undefined}
      labels={{
        loading: 'Loading',
        error: 'Failed',
        openInNewTab: 'Open in new tab',
        fullscreen: 'Fullscreen',
        exitFullscreen: 'Exit fullscreen',
        close: 'Close',
      }}
    />,
  );
};

const isNewTabLinkShown = () => screen.queryByRole('link', { name: 'Open in new tab' }) !== null;

test.each<[string, PreviewKind, string, string]>([
  ['song.mp3', 'audio', 'text/html', 'audio/mpeg'],
  ['photo.png', 'image', 'text/html', 'image/png'],
  ['photo.png', 'image', 'image/svg+xml', 'image/png'],
  ['clip.mp4', 'video', 'text/html', 'video/mp4'],
  ['clip.webm', 'video', 'application/octet-stream', 'video/webm'],
])('%s (%s) served as %s is opened as %s', async (name, kind, serverType, expectedType) => {
  renderPreview(name, kind, serverType);

  await waitFor(() => assert.equal(isNewTabLinkShown(), true));
  assert.deepEqual(createdBlobs.map((blob) => blob.type), [expectedType]);
});

test('an SVG keeps its type for the inline image and gets no new-tab link', async () => {
  renderPreview('logo.svg', 'image', 'image/svg+xml', '<svg/>');

  await waitFor(() => assert.equal(createdBlobs.length, 1));
  await screen.findByRole('img');
  assert.equal(createdBlobs[0].type, 'image/svg+xml');
  assert.equal(isNewTabLinkShown(), false);
});
