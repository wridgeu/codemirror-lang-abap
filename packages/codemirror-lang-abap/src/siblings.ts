// Reading a statement token by token. Comments and pragmas may stand between any two of its
// tokens (the grammar skips them), so stepping from one to the next passes over them.
import type { Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

const SKIPPED = new Set(['LineComment', 'Pragma']);

/** `node`, or the nearest sibling after it (before it, unless `forward`) that is no comment or pragma. */
export function meaningful(node: SyntaxNode | null, forward = true): SyntaxNode | null {
  while (node && SKIPPED.has(node.name)) node = forward ? node.nextSibling : node.prevSibling;
  return node;
}

/** The next sibling that is no comment or pragma. */
export const nextOf = (node: SyntaxNode): SyntaxNode | null => meaningful(node.nextSibling);

/** The previous sibling that is no comment or pragma. */
export const prevOf = (node: SyntaxNode): SyntaxNode | null => meaningful(node.prevSibling, false);

/** A node's text, lower-cased. */
export const lowerText = (node: SyntaxNode, doc: Text): string =>
  doc.sliceString(node.from, node.to).toLowerCase();

/** Whether `node` is a keyword spelled `word` (lower case). */
export const isWord = (node: SyntaxNode | null | undefined, word: string, doc: Text): boolean =>
  node?.name === 'Keyword' && lowerText(node, doc) === word;
