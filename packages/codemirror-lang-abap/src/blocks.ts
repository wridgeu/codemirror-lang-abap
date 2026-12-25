// The blocks of lezer-abap's syntax tree: which keyword closes each, which have no closer, and which
// hold native SQL.
import type { Input, SyntaxNode, SyntaxNodeRef } from '@lezer/common';
import { parser } from 'lezer-abap';

import { prevOf } from './siblings.ts';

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
  const end = block.lastChild;
  // `ENDIF ##NEEDED.`: a pragma or comment may stand before the period.
  const last = end?.name === '.' ? prevOf(end) : end;
  return last && CLOSERS.has(last.name) ? last : null;
}

/** Whether a node has no closing keyword of its own: a branch, a report event or a section. */
export const openEnded = (name: string): boolean =>
  name.endsWith('Branch') || name === 'EventBlock' || name === 'SectionBlock';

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
  const before = node.prevSibling!.to;
  return before + source.read(before, node.from).lastIndexOf('\n') + 1;
}

/**
 * The body of an EXEC SQL block or an AMDP method, which is native SQL but for the ABAP comments in
 * it. It ends at the line of the closing keyword, or of what stands there instead (ENDCLASS), and
 * without either at the end of the block. Null for any other node.
 */
export function sqlBody(ref: SyntaxNodeRef, source: Source): Span | null {
  if (ref.name !== 'ExecSqlBlock' && ref.name !== 'MethodBlock') {
    return null;
  }
  const block = ref.node;
  const header = block.firstChild!;
  if (ref.name === 'MethodBlock' && !header.getChild('AmdpMethod')) {
    return null;
  }
  const last = block.lastChild!;
  const end = closer(block) ?? (last.type.isError ? last : null);
  // While the body is typed at the end of the text, its last line is still SQL, even if blank.
  const to = end && end.from < source.length ? lineStart(end, source) : block.to;
  return { from: header.to, to };
}
