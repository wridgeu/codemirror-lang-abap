import { syntaxTree } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';

import { nameFrom } from './nodes.ts';
import { nameAt, occurrences } from './references.ts';

const mark = Decoration.mark({ class: 'cm-abap-occurrence' });

/** The name token at the cursor when there is no selection, or null. */
function activeName(view: EditorView): SyntaxNode | null {
  const { state } = view;
  const { main } = state.selection;
  return main.empty ? nameAt(state, main.head) : null;
}

/** Whether `node` spans the same range as `last` (or both are null). */
const sameRange = (node: SyntaxNode | null, last: { from: number; to: number } | null): boolean =>
  node === null ? last === null : last !== null && node.from === last.from && node.to === last.to;

/**
 * Marks of the occurrences of `node` in what the editor shows: a name used across a large
 * document costs only its visible part.
 */
function occurrenceMarks(view: EditorView, node: SyntaxNode | null): DecorationSet {
  if (!node) return Decoration.none;
  const found = occurrences(view.state, node, view.visibleRanges);
  return Decoration.set(found.map((n) => mark.range(nameFrom(n, view.state.doc), n.to)));
}

const plugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private last: { from: number; to: number } | null = null;

    constructor(view: EditorView) {
      this.decorations = this.rebuild(view, activeName(view));
    }

    update(update: ViewUpdate) {
      const reparsed = syntaxTree(update.state) !== syntaxTree(update.startState);
      if (update.docChanged || update.viewportChanged || reparsed) {
        this.decorations = this.rebuild(update.view, activeName(update.view));
      } else if (update.selectionSet) {
        const node = activeName(update.view);
        if (!sameRange(node, this.last)) this.decorations = this.rebuild(update.view, node);
      }
    }

    private rebuild(view: EditorView, node: SyntaxNode | null): DecorationSet {
      this.last = node ? { from: node.from, to: node.to } : null;
      return occurrenceMarks(view, node);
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
