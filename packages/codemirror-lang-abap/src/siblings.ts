// Reading a statement token by token. Comments and pragmas may stand between any two of its
// tokens (the grammar skips them), so stepping from one to the next passes over them.
import type { Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

/**
 * `node`, or the nearest sibling after it (before it, unless `forward`) that is no comment or
 * pragma, nor text no statement can hold. (An error node is a sibling like others.)
 */
export function meaningful(node: SyntaxNode | null, forward = true): SyntaxNode | null {
  while (node?.type.isSkipped && !node.type.isError) {
    node = forward ? node.nextSibling : node.prevSibling;
  }
  return node;
}

/** The next sibling that is no comment or pragma. */
export const nextOf = (node: SyntaxNode): SyntaxNode | null => meaningful(node.nextSibling);

/** The previous sibling that is no comment or pragma. */
export const prevOf = (node: SyntaxNode): SyntaxNode | null => meaningful(node.prevSibling, false);

/** `node`, or the nearest sibling before it that is code: also no error node, unlike `prevOf`. */
export function lastCode(node: SyntaxNode | null): SyntaxNode | null {
  while (node?.type.isSkipped) node = node.prevSibling;
  return node;
}

/** A node's text, lower-cased. */
export const lowerText = (node: SyntaxNode, doc: Text): string =>
  doc.sliceString(node.from, node.to).toLowerCase();

/** One of the statements a chain stands for, see unchained. */
interface Unchained {
  /** Where its own text starts, after a comma; the text before the colon belongs to all of them. */
  from: number;
  /** Its tokens, without the period that ends the statement. */
  tokens: SyntaxNode[];
}

/**
 * The statements a chained statement stands for, written out: `INSERT a` and `INSERT b` for
 * `INSERT: a, b.` One for a statement without a colon.
 */
export function unchained(statement: SyntaxNode): Unchained[] {
  let last: Unchained = { from: statement.from, tokens: [] };
  const statements = [last];
  let shared: SyntaxNode[] | undefined;
  for (let node = statement.firstChild; node; node = nextOf(node)) {
    if (node.name === ':') shared ??= [...last.tokens];
    else if (node.name === ',' && shared)
      statements.push((last = { from: node.to, tokens: [...shared] }));
    else if (node.name !== '.' && !node.type.isError) last.tokens.push(node);
  }
  return statements;
}

/** Whether `node` is a keyword spelled `word` (lower case). */
export const isWord = (node: SyntaxNode | null | undefined, word: string, doc: Text): boolean =>
  node?.name === 'Keyword' && lowerText(node, doc) === word;
