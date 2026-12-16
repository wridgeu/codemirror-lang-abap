import type { Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

import { NAME_TOKENS } from './nodes.ts';
import { chainEnd, lowerText } from './scope.ts';
import { nextOf } from './siblings.ts';

/** Open SQL set operators that combine query branches (`UNION`, `INTERSECT`, `EXCEPT`). */
export const SQL_SET_OPS = new Set(['union', 'intersect', 'except']);

/** Token names allowed as an Open SQL `AS <alias>` identifier (including contextual keywords). */
export const ALIAS_TOKENS = new Set([
  ...NAME_TOKENS,
  'Keyword',
  'TypeName',
  'BuiltinFunction',
  'BuiltinConstant',
  'SystemVariable',
  'OperatorWord',
  'Self',
]);

/** SQL clause keywords that do not name a database table unless explicitly followed by `AS`. */
const NON_TABLE_KEYWORDS = new Set([
  'where',
  'into',
  'appending',
  'fields',
  'group',
  'having',
  'on',
  'union',
  'intersect',
  'except',
]);

/** Whether `node` is a top-level statement container (`Statement` or `BlockHeader`). */
export const isStatementNode = (node: SyntaxNode): boolean =>
  node.name === 'Statement' || node.name === 'BlockHeader';

/** The first meaningful token inside a `Statement`, `BlockHeader`, or subquery `ParenGroup`. */
export function scopeFirstToken(scope: SyntaxNode): SyntaxNode | null {
  const first = scope.firstChild;
  if (!first) return null;
  return scope.name === 'ParenGroup' ? nextOf(first) : first;
}

/** Whether `name` is an Open SQL `@` host-escape token (`HostVariable`, `HostExpression`, `HostMarker`). */
export const isHostNode = (name: string): boolean =>
  name === 'HostVariable' || name === 'HostExpression' || name === 'HostMarker';

/** Whether `sel` (`+`) sits immediately before `pos` (optionally separated only by an escape `!`). */
export const isOffsetAdjacent = (sel: SyntaxNode, pos: number, doc?: Text): boolean =>
  sel.to === pos ||
  (doc !== undefined && sel.to + 1 === pos && doc.sliceString(sel.to, pos) === '!');

/** Whether `node` is the Open SQL `AS` keyword (including recovered `Identifier` mid-edit). */
export const isAsToken = (node: SyntaxNode | null, doc: Text): boolean =>
  !!node &&
  (node.name === 'Keyword' || node.name === 'Identifier') &&
  lowerText(node, doc) === 'as';

/** Reads an `AS <alias>` (or chained `AS:`) immediately after `node`. */
export function readAliasAfter(node: SyntaxNode, doc: Text): string | SyntaxNode | undefined {
  const asKw = nextOf(node);
  const alias = isAsToken(asKw, doc) ? nextOf(asKw!) : null;
  if (!alias) return undefined;
  if (alias.name === ':') return alias;
  return ALIAS_TOKENS.has(alias.name) ? lowerText(alias, doc) : undefined;
}

/** Whether `table` can name a static database table/view in an Open SQL `FROM`/`JOIN` clause. */
function isTableToken(table: SyntaxNode, doc: Text): boolean {
  if (NAME_TOKENS.has(table.name)) return true;
  if (!ALIAS_TOKENS.has(table.name)) return false;
  return !NON_TABLE_KEYWORDS.has(lowerText(table, doc)) || isAsToken(nextOf(table), doc);
}

/** Reads a single table (with optional CDS parameter group) and optional `AS alias`. */
export function readTableEntry(
  table: SyntaxNode,
  doc: Text,
): { table: string; alias?: string | SyntaxNode } | null {
  if (!isTableToken(table, doc)) return null;
  const after = nextOf(table);
  const anchor = after?.name === 'ParenGroup' && table.to === after.from ? after : table;
  const alias = readAliasAfter(anchor, doc);
  return alias ? { table: lowerText(table, doc), alias } : { table: lowerText(table, doc) };
}

/**
 * Child source nodes inside a parenthesized Open SQL `FROM`/`JOIN` group:
 * - `null` for a subquery `( SELECT ... )` (caller should skip it),
 * - `[]` for a dynamic source `(lv_tab)` (caller should treat `group` itself as opaque),
 * - `[first, ...joins]` for a parenthesized join tree `( a JOIN b ... )`.
 */
export function joinGroupChildren(group: SyntaxNode, doc: Text): SyntaxNode[] | null {
  const first = group.firstChild ? nextOf(group.firstChild) : null;
  if (!first || first.name === 'SELECT' || lowerText(first, doc) === 'select') return null;
  const joins: SyntaxNode[] = [];
  for (let child = first.nextSibling; child; child = child.nextSibling) {
    if (child.name !== 'Keyword' || lowerText(child, doc) !== 'join') continue;
    const next = nextOf(child);
    if (next) joins.push(next);
  }
  if (joins.length === 0 && first.name !== 'ParenGroup') return [];
  return [first, ...joins];
}

/** End anchor of an opaque Open SQL data source (`@itab[...]`, `@(...)`, or CTE `+cte`), or null. */
export function opaqueSourceAnchor(node: SyntaxNode, doc: Text): SyntaxNode | null {
  if (node.name === 'HostVariable' || node.name === 'HostExpression') {
    const end = chainEnd(node);
    const next = end.nextSibling;
    return next?.name === 'BracketGroup' && end.to === next.from ? next : end;
  }
  if (node.name === 'Operator' && doc.sliceString(node.from, node.to) === '+') {
    return nextOf(node);
  }
  return null;
}
