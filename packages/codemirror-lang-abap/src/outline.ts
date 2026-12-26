import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

import { chainEnd } from './chains.ts';
import { blockName } from './declarations.ts';
import { NAMES } from './nodes.ts';
import { lowerText, nextOf } from './siblings.ts';

/** An entry of abapOutline: a class, interface, procedure or report event. */
export interface AbapOutlineEntry {
  /** The kind of block or declaration. */
  kind: 'class' | 'interface' | 'method' | 'form' | 'function' | 'module' | 'event';
  /** The name as written (`lcl_app`, `zif_a~run`), or the event's words (`START-OF-SELECTION`). */
  name: string;
  /**
   * The start of the block, from its keyword; for a method of a class or interface definition, the
   * start of its name.
   */
  from: number;
  /**
   * The end of the block; for a method of a class or interface definition, the end of the `,` or
   * `.` after its declaration.
   */
  to: number;
  /** The methods of a class or interface: those declared in a definition, those implemented in an implementation. */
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

/** The name of an outline block: the name after its keyword, or an event's whole header. */
function nameOf(state: EditorState, block: SyntaxNode): string {
  if (block.name !== 'EventBlock') return blockName(block, state.doc);
  const first = block.firstChild!.firstChild!;
  let name = state.doc.sliceString(first.from, first.to);
  for (let last = first, node = nextOf(first); node && node.name !== '.'; node = nextOf(node)) {
    // No gap where the source has none: `AT SELECTION-SCREEN ON s-low`.
    if (node.from > last.to) name += ' ';
    name += state.doc.sliceString(node.from, node.to);
    last = node;
  }
  return name;
}

// The statements that declare methods in a class definition.
const DECLARES_METHODS = new Set(['methods', 'class-methods']);

/** The end of the declaration that starts at `node`: the `,` or `.` after it. */
function declarationEnd(node: SyntaxNode): number {
  let end: SyntaxNode | null = node;
  while (end && end.name !== ',' && end.name !== '.') end = nextOf(end);
  return end?.to ?? node.to;
}

/**
 * The methods a METHODS or CLASS-METHODS statement declares: the name after the keyword, and in a
 * chain (`METHODS: run, go.`) each name after `:` and `,`.
 */
function declaredMethods(state: EditorState, statement: SyntaxNode): AbapOutlineEntry[] {
  const keyword = statement.firstChild!;
  if (!DECLARES_METHODS.has(lowerText(keyword, state.doc))) return [];
  const chained = nextOf(keyword)?.name === ':';
  const out: AbapOutlineEntry[] = [];
  for (let prev = keyword, node = nextOf(keyword); node; prev = node, node = nextOf(node)) {
    const heads = chained ? prev.name === ':' || prev.name === ',' : prev === keyword;
    if (!heads || !NAMES.has(node.name)) continue;
    const name = state.doc.sliceString(node.from, chainEnd(node).to);
    const to = chained ? declarationEnd(node) : statement.to;
    out.push({ kind: 'method', name, from: node.from, to, children: [] });
    if (!chained) break;
  }
  return out;
}

/**
 * The outline entries among `parent`'s children; classes and interfaces get their methods as
 * children: the method blocks of an implementation, the declarations of a definition.
 */
function entries(state: EditorState, parent: SyntaxNode, inDefinition = false): AbapOutlineEntry[] {
  const out: AbapOutlineEntry[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (
      node.name === 'SectionBlock' ||
      node.name === 'EnhancementBlock' ||
      node.name === 'EnhancementSectionBlock'
    ) {
      out.push(...entries(state, node, inDefinition));
      continue;
    }
    if (node.name === 'Statement' && inDefinition) {
      out.push(...declaredMethods(state, node));
      continue;
    }
    const kind = KINDS[node.name];
    if (!kind) continue;
    const { from, to } = node;
    const children = kind === 'class' || kind === 'interface' ? entries(state, node, true) : [];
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
