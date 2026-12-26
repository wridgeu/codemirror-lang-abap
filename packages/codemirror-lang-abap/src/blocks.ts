// The blocks of lezer-abap's syntax tree: which keyword closes each, which have no closer, and which
// hold native SQL.
import type { Input, NodeType, SyntaxNode, SyntaxNodeRef } from '@lezer/common';
import { parser } from 'lezer-abap';

import { lastCode } from './siblings.ts';

/**
 * The node names of the closing keywords: the grammar's END... terms (ENDIF, END_OF_DEFINITION, END
 * of END OF), read from the parser and not listed again.
 */
export const CLOSERS: ReadonlySet<string> = new Set(
  parser.nodeSet.types.map((type) => type.name).filter((name) => name.startsWith('END')),
);

/**
 * The closer of each opening keyword, by node name: END and the keyword (IF: ENDIF, TEST_SEAM:
 * END_TEST_SEAM), but for the two that do not follow the pattern.
 */
export const closerOf: ReadonlyMap<string, string> = new Map([
  ...parser.nodeSet.types.flatMap(({ name }) => {
    const close = [`END${name}`, `END_${name}`].find((word) => CLOSERS.has(word));
    return close ? [[name, close] as const] : [];
  }),
  ['DEFINE', 'END_OF_DEFINITION'],
  ['CATCH_SYSTEM_EXCEPTIONS', 'ENDCATCH'],
]);

/** The block's closing keyword node, or null while the block is still unclosed. */
export function closer(block: SyntaxNode): SyntaxNode | null {
  const end = lastCode(block.lastChild);
  // `ENDIF ##NEEDED.`: a pragma or comment may stand before the period.
  const last = end?.name === '.' ? lastCode(end.prevSibling) : end;
  return last && CLOSERS.has(last.name) ? last : null;
}

/** Whether the node type is that of a block, a branch or the whole program. */
export const isBlock = ({ name, isTop }: NodeType): boolean =>
  isTop || /(?:Block|Branch)$/u.test(name);

/**
 * The innermost block still open at `pos`, a place between the statements of `block`: the parser
 * ends a block without its END, a branch, a section and an event at their last statement.
 */
export function openBlock(block: SyntaxNode, pos: number): SyntaxNode {
  const last = lastCode(block.childBefore(pos));
  return last && isBlock(last.type) && !closer(last) ? openBlock(last, pos) : block;
}

/** Whether a node is a part of the block around it, whose closing keyword follows: branch or section. */
export const isPart = (name: string): boolean => name.endsWith('Branch') || name === 'SectionBlock';

/** Whether a node has no closing keyword of its own: a branch, a section or a report event. */
export const openEnded = (name: string): boolean => isPart(name) || name === 'EventBlock';

/** A stretch of the document. */
export interface Span {
  from: number;
  to: number;
}

/** The text of the document, with `\n` for each line break. */
export type Source = Pick<Input, 'length' | 'read'>;

/**
 * Where the line of `node` starts, or where the node before it ends if both are on one line.
 * `node` is not the first one of its parent.
 */
export function lineStart(node: SyntaxNode, source: Source): number {
  const before = node.prevSibling?.to ?? 0;
  return before + source.read(before, node.from).lastIndexOf('\n') + 1;
}

/** Whether the node is a block with native SQL in it: EXEC SQL or an AMDP method. */
export const holdsSql = (ref: SyntaxNodeRef): boolean =>
  ref.name === 'ExecSqlBlock' ||
  (ref.name === 'MethodBlock' && ref.node.firstChild!.getChild('AmdpMethod') !== null);

/**
 * The body of an EXEC SQL block or an AMDP method, which is native SQL but for the ABAP comments in
 * it. It ends at the line of the closing keyword, or without one at the end of the block. Null for
 * any other node.
 */
export function sqlBody(ref: SyntaxNodeRef, source: Source): Span | null {
  if (!holdsSql(ref)) {
    return null;
  }
  const block = ref.node;
  const end = closer(block);
  return { from: block.firstChild!.to, to: end ? lineStart(end, source) : block.to };
}
