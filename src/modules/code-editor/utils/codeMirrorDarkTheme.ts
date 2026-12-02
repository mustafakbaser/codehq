import { oneDark } from '@codemirror/theme-one-dark';
import { EditorView } from '@codemirror/view';

/**
 * Used by code-editor and prd-editor: One Dark's tokens on the app's own
 * surface, where they all reach 4.5:1 and the editor matches its surroundings.
 */
export const codeMirrorDarkTheme = [
  EditorView.theme(
    {
      '&, .cm-gutters': { backgroundColor: 'hsl(var(--background))' },
      '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'hsl(var(--muted) / 0.5)' },
    },
    { dark: true },
  ),
  oneDark,
];
