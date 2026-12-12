import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

import { nextOf } from './siblings.ts';

/** An entry of abapOutline: a class, interface, procedure or report event. */
export interface AbapOutlineEntry {
  kind: 'class' | 'interface' | 'method' | 'form' | 'function' | 'module' | 'event';
  /** The name as written (`lcl_app`, `zif_a~run`), or the event's words (`START-OF-SELECTION`). */
  name: string;
  /** The whole block, from its keyword to its end. */
  from: number;
  to: number;
  /** The methods of a class implementation. */
  children: AbapOutlineEntry[];
}

const KINDS: Record<string, AbapOutlineEntry['kind']> = {
  ClassBlock: 'class',
  InterfaceBlock: 'interface',
  MethodBlock: 'method',
  FormBlock: 'form',
  FunctionBlock: 'function',
  ModuleBlock: 'module',
  EventBlock: 'event',
};

/** The name of an outline block: the word after its keyword, or an event's whole header. */
function nameOf(state: EditorState, block: SyntaxNode): string {
  const header = block.firstChild;
  // Stryker disable next-line ConditionalExpression: blocks always start with their header.
  if (!header) return '';
  const text = (from: number) => state.doc.sliceString(from, header.to).replace(/\.$/u, '').trim();
  if (block.name === 'EventBlock') return text(header.from).replaceAll(/\s+/gu, ' ');
  // The name starts at the node after the keyword, past comments (`FORM " note` / `f.`).
  const name = header.firstChild && nextOf(header.firstChild);
  return text(name?.from ?? header.from).split(/[\s"]/u)[0] ?? '';
}

/** The outline entries among `parent`'s children; classes get their methods as children. */
function entries(state: EditorState, parent: SyntaxNode): AbapOutlineEntry[] {
  const out: AbapOutlineEntry[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    const kind = KINDS[node.name];
    if (!kind) continue;
    const { from, to } = node;
    const children = kind === 'class' ? entries(state, node) : [];
    out.push({ kind, name: nameOf(state, node), from, to, children });
  }
  return out;
}

// How long abapOutline parses on (ms): enough for most documents, short enough for a keystroke.
const PARSE_BUDGET = 20;

/**
 * The document's outline: its classes (with their methods), interfaces, forms, function modules,
 * dialog modules and report events, in document order, for an outline panel or breadcrumbs. A
 * document that takes longer to parse than a few milliseconds gets the outline of the tree
 * parsed so far, which the editor's background parse extends: ask again when the tree changes.
 */
export function abapOutline(state: EditorState): AbapOutlineEntry[] {
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET) ?? syntaxTree(state);
  return entries(state, tree.topNode);
}
