// Chains of names and selectors, as siblings with nothing between them in the syntax tree
// (`lo->attr-comp`, `lcl=>create( iv = 1 )->get( )`, `lt[ 1 ]-comp`): where one starts and ends, and
// its text, which lookups and completion split into names.
import type { Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

import { CHAIN, CONSTRUCTORS, nameFrom, SELECTORS } from './nodes.ts';
import { isWord, nextOf, prevOf } from './siblings.ts';

/** Whether `group` is a completed, non-empty table expression `[ ... ]` (not `tab[]`). */
export const isTableIndex = (group: SyntaxNode | null): group is SyntaxNode =>
  group?.name === 'BracketGroup' &&
  group.lastChild!.name === ']' &&
  nextOf(group.firstChild!)!.name !== ']';

/** The field symbol of a `@<fs>` host expression, which can root a chain in ABAP SQL. */
const hostFieldSymbol = (node: SyntaxNode): SyntaxNode | null =>
  node.name === 'HostExpression' ? node.getChild('FieldSymbol') : null;

/** Whether `node` is a chain operand (name, field symbol, or `@<fs>` host, not a selector). */
export const isChainOperand = (node: SyntaxNode | null): node is SyntaxNode =>
  node !== null &&
  ((CHAIN.has(node.name) && !SELECTORS.has(node.name)) || hostFieldSymbol(node) !== null);

/** Whether `node` is a call's `( )` or a table expression `[ ... ]` that a chain goes on after. */
function isPassed(node: SyntaxNode): boolean {
  if (node.name !== 'ParenGroup' && !isTableIndex(node)) return false;
  const next = node.nextSibling;
  return next?.from === node.to && (SELECTORS.has(next.name) || isTableIndex(next));
}

/** Whether `node` is part of a chain: a name, a selector, a `@<fs>` host, or a group it passes. */
const inChain = (node: SyntaxNode): boolean =>
  CHAIN.has(node.name) || hostFieldSymbol(node) !== null || isPassed(node);

/** The last token of the chain that starts at `node` (`lcl=>ty` from `lcl`, through `m( )->`, `t[ 1 ]-`). */
export function chainEnd(node: SyntaxNode): SyntaxNode {
  let end = node;
  for (let n = node.nextSibling; n?.from === end.to && inChain(n); n = n.nextSibling) end = n;
  return end;
}

/** The first token of the chain that ends with `node`: `lcl` of `lcl=>create( )->get`, `t` of `t[ 1 ]-c`. */
export function chainStart(node: SyntaxNode): SyntaxNode {
  let first = node;
  for (let n = node.prevSibling; n?.to === first.from && inChain(n); n = n.prevSibling) first = n;
  return first;
}

/**
 * The end of the operand that starts at `node`: its chain, and the call or table expression that
 * ends it (`lo->get( )`, `lt[ 1 ]`).
 */
export function operandEnd(node: SyntaxNode): SyntaxNode {
  const end = chainEnd(node);
  const group = end.nextSibling;
  if (group?.from !== end.to) return end;
  return group.name === 'ParenGroup' || group.name === 'BracketGroup' ? group : end;
}

/**
 * The constructor operator before the operand at `first`, as typed: `VALUE` of `VALUE t( )`, not
 * the addition of `MOVE EXACT a TO b`.
 */
export function constructorBefore(first: SyntaxNode, doc: Text): string {
  const word = prevOf(first);
  if (word?.name !== 'Keyword' || isWord(prevOf(word), 'move', doc)) return '';
  const operator = doc.sliceString(word.from, word.to);
  return CONSTRUCTORS.has(operator.toLowerCase()) ? operator : '';
}

/**
 * The name the operand that starts at `first` starts with, past a constructor's operator: `lo` of
 * `lo->get( )`, `t` of `VALUE t( )`. Null for a literal, `VALUE #( )` and other expressions.
 */
export function operandName(first: SyntaxNode | null, doc: Text): SyntaxNode | null {
  const next = first && nextOf(first);
  const name = next && constructorBefore(next, doc) ? next : first;
  return isChainOperand(name) ? name : null;
}

// How a chain's text writes a call and a table expression, whatever they hold: `create( )`, `tab[ ]`.
export const CALL = '( )';
export const ROW = '[ ]';

function chainPart(node: SyntaxNode, doc: Text): string {
  if (node.name === 'ParenGroup') return CALL;
  if (node.name === 'BracketGroup') return ROW;
  const name = hostFieldSymbol(node) ?? node;
  return doc.sliceString(nameFrom(name, doc), name.to);
}

/**
 * The text of the chain from `first` to `last`, as typed but with call arguments and table
 * expressions normalized (`lcl=>create( )->get`, `lt[ ]-comp`), and with the constructor operator
 * where it passes the constructor's parentheses (`NEW lcl( )->run`, `VALUE t( )-comp`).
 */
export function chainOf(first: SyntaxNode, last: SyntaxNode, doc: Text): string {
  let text = '';
  for (let n: SyntaxNode | null = first; n && n.from <= last.from; n = n.nextSibling)
    text += chainPart(n, doc);
  const operator = text.includes(CALL) ? constructorBefore(first, doc) : '';
  return operator ? `${operator} ${text}` : text;
}

/** The text of the operand that starts at `name`, lower-cased: `lcl=>ty_s`, `lo->get( )`, `lt[ ]`. */
export const operandText = (name: SyntaxNode, doc: Text): string =>
  chainOf(name, operandEnd(name), doc).toLowerCase();

const SELECTOR = /(->|=>|~|-)/u;
// The constructor that starts a chain's text: only its operator has a space after a word.
const CONSTRUCTOR = /^\w+ .*?\( \)/u;

/**
 * The names and selectors of a chain's text, in turn: `lo->attr` gives `lo`, `->`, `attr`. What a
 * constructor gives is one name, whatever its type is: `NEW lcl=>ty( )->comp` gives
 * `NEW lcl=>ty( )`, `->`, `comp`.
 */
export function partsOf(text: string): string[] {
  const constructor = CONSTRUCTOR.exec(text)?.[0] ?? '';
  const parts = text.slice(constructor.length).split(SELECTOR);
  parts[0] = constructor + parts[0];
  return parts;
}
