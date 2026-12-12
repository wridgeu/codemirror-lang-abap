// Comments and pragmas may stand between any two tokens of a statement (the grammar skips them),
// so reading a statement token by token passes over them.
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
