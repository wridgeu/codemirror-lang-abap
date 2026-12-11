import { syntaxTree } from '@codemirror/language';
import type { EditorState, Extension } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';

import { nameAt, occurrences } from './names.ts';

const mark = Decoration.mark({ class: 'cm-abap-occurrence' });

/** Marks of the occurrences of the name at the cursor, none for a selection or no name. */
function occurrenceMarks(state: EditorState): DecorationSet {
  const { main } = state.selection;
  const node = main.empty ? nameAt(state, main.head) : null;
  if (!node) return Decoration.none;
  return Decoration.set(occurrences(state, node).map((n) => mark.range(n.from, n.to)));
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = occurrenceMarks(view.state);
    }
    update(update: ViewUpdate) {
      const reparsed = syntaxTree(update.state) !== syntaxTree(update.startState);
      if (update.docChanged || update.selectionSet || reparsed) {
        this.decorations = occurrenceMarks(update.state);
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
