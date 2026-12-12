import { syntaxTree } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';

import { nameAt, occurrences } from './scope.ts';

const mark = Decoration.mark({ class: 'cm-abap-occurrence' });

/**
 * Marks of the occurrences of the name at the cursor in what the editor shows, none for a
 * selection or no name: a name used across a large document costs only its visible part.
 */
function occurrenceMarks(view: EditorView): DecorationSet {
  const { state } = view;
  const { main } = state.selection;
  const node = main.empty ? nameAt(state, main.head) : null;
  if (!node) return Decoration.none;
  const found = occurrences(state, node, view.visibleRanges);
  return Decoration.set(found.map((n) => mark.range(n.from, n.to)));
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = occurrenceMarks(view);
    }
    update(update: ViewUpdate) {
      const reparsed = syntaxTree(update.state) !== syntaxTree(update.startState);
      if (update.docChanged || update.selectionSet || update.viewportChanged || reparsed) {
        this.decorations = occurrenceMarks(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

const theme = EditorView.baseTheme({
  '&light .cm-abap-occurrence': { backgroundColor: '#c8d8f080' },
  '&dark .cm-abap-occurrence': { backgroundColor: '#3a4a6680' },
});

/**
 * Highlights the other occurrences of the name at the cursor: in its procedure if the method,
 * form, function module or dialog module declares it, else in the whole document except
 * procedures that declare their own. Keywords, literals and comments are never names. The marks
 * have the class `cm-abap-occurrence`.
 */
export function abapOccurrences(): Extension {
  return [plugin, theme];
}
