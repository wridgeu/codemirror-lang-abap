import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

import { blockName, chainEnd } from './scope.ts';
import { meaningful, nextOf } from './siblings.ts';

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
  const header = block.firstChild;
  // Stryker disable next-line ConditionalExpression: blocks always start with their header.
  if (!header) return '';
  const parts: string[] = [];
  for (let node = meaningful(header.firstChild); node; node = nextOf(node)) {
    if (node.name === '.') break;
    parts.push(state.doc.sliceString(node.from, node.to).replaceAll(/\s+/gu, ' '));
  }
  return parts.join(' ');
}

// The statements that declare methods in a class definition.
const DECLARES_METHODS = /^(?:class-)?methods$/iu;
// A method name, which the parser reads as a keyword where it may start a statement (`, stop`).
const NAME_NODES = new Set(['Identifier', 'Keyword']);

/** The end of the declaration that starts at `node`: the `,` or `.` after it. */
function declarationEnd(node: SyntaxNode): number {
  let end: SyntaxNode | null = node;
  while (end && end.name !== ',' && end.name !== '.') end = nextOf(end);
  return end?.to ?? node.to;
}

/** The last node of a method's name in a METHODS declaration (`lif~stop` included). */
function methodNameEnd(node: SyntaxNode): SyntaxNode {
  const end = chainEnd(node);
  if (end.name !== 'InterfaceSelector') return end;
  const after = nextOf(end);
  return after && NAME_NODES.has(after.name) ? after : end;
}

/**
 * The methods a METHODS or CLASS-METHODS statement declares: the name after the keyword, and in a
 * chain (`METHODS: run, go.`) each name after `:` and `,`.
 */
function declaredMethods(state: EditorState, statement: SyntaxNode): AbapOutlineEntry[] {
  const keyword = meaningful(statement.firstChild);
  if (!keyword || !DECLARES_METHODS.test(state.doc.sliceString(keyword.from, keyword.to))) {
    return [];
  }
  const out: AbapOutlineEntry[] = [];
  for (let prev = keyword, node = nextOf(keyword); node; prev = node, node = nextOf(node)) {
    const heads = prev === keyword || prev.name === ':' || prev.name === ',';
    if (!heads || !NAME_NODES.has(node.name)) continue;
    const name = state.doc.sliceString(node.from, methodNameEnd(node).to);
    out.push({ kind: 'method', name, from: node.from, to: declarationEnd(node), children: [] });
  }
  return out;
}

/** The methods a class or interface definition declares. */
function definedMethods(state: EditorState, block: SyntaxNode): AbapOutlineEntry[] {
  const statements =
    block.name === 'InterfaceBlock'
      ? block.getChildren('Statement')
      : block.getChildren('SectionBlock').flatMap((section) => section.getChildren('Statement'));
  return statements.flatMap((statement) => declaredMethods(state, statement));
}

/**
 * The outline entries among `parent`'s children; classes and interfaces get their methods as
 * children: the method blocks of an implementation, the declarations of a definition.
 */
function entries(state: EditorState, parent: SyntaxNode): AbapOutlineEntry[] {
  const out: AbapOutlineEntry[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    const kind = KINDS[node.name];
    if (!kind) continue;
    const { from, to } = node;
    let children: AbapOutlineEntry[] = [];
    if (kind === 'class') children = [...entries(state, node), ...definedMethods(state, node)];
    else if (kind === 'interface') children = definedMethods(state, node);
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
