// The blocks of lezer-abap's syntax tree: which keyword closes each, and which have no closer.
import type { SyntaxNode } from '@lezer/common';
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
