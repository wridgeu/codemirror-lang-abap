import { syntaxTree } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';

import { nameFrom } from './nodes.ts';
import { nameAt, occurrences } from './references.ts';

const mark = Decoration.mark({ class: 'cm-abap-occurrence' });

interface Marks {
  decorations: DecorationSet;
  active: { from: number; to: number } | null;
}

/**
 * Marks of the occurrences of the name at the cursor, if nothing is selected, in what the editor
 * shows: a name used across a large document costs only its visible part.
 */
function occurrenceMarks({ state, visibleRanges }: EditorView): Marks {
  const { main } = state.selection;
  const name = main.empty ? nameAt(state, main.head) : null;
  if (!name) return { decorations: Decoration.none, active: null };
  const found = occurrences(state, name, visibleRanges);
  return {
    decorations: Decoration.set(
      found.map((node) => mark.range(nameFrom(node, state.doc), node.to)),
    ),
    active: { from: name.from, to: name.to },
  };
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    #active: { from: number; to: number } | null;

    constructor(view: EditorView) {
      ({ decorations: this.decorations, active: this.#active } = occurrenceMarks(view));
    }

    update({ view, state, startState, selectionSet, viewportChanged }: ViewUpdate) {
      // An edit gives a new tree, and so does the parser as it gets on with a long document.
      const reparsed = syntaxTree(state) !== syntaxTree(startState);
      if (!selectionSet && !viewportChanged && !reparsed) return;
      if (!viewportChanged && !reparsed && this.#active) {
        const { main } = state.selection;
        if (main.empty && main.head >= this.#active.from && main.head <= this.#active.to) return;
      }
      ({ decorations: this.decorations, active: this.#active } = occurrenceMarks(view));
    }
  },
  { decorations: (v) => v.decorations },
);

const theme = EditorView.baseTheme({
  '&light .cm-abap-occurrence': { backgroundColor: '#c8d8f080' },
  '&dark .cm-abap-occurrence': { backgroundColor: '#3a4a6680' },
});

/**
 * Highlights the other occurrences of the name at the cursor: the names that refer to the same
 * declaration, a name alone looked up where it stands (procedure, method parameters, class, global
 * names) and one after a selector in what the chain before it is (`lo->attr`, `ls-comp`).
 * Keywords, literals and comments are never names. The marks have the class `cm-abap-occurrence`.
 */
export function abapOccurrences(): Extension {
  return [plugin, theme];
}
