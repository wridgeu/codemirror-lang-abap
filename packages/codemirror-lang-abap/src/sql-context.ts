import type { Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

import { chainEnd } from './chains.ts';
import { NAME_TOKENS } from './nodes.ts';
import { isWord, lowerText, nextOf, prevOf } from './siblings.ts';

export type SqlClause = 'db' | 'abap' | 'cond';

// Resolution distinguishes database names from ABAP operands and predicates. Completion
// also needs to distinguish columns from other database names, such as a FROM target.
const CLAUSES = new Map<string, { operand: SqlClause; columns: boolean }>([
  ['select', { operand: 'db', columns: true }],
  ['fields', { operand: 'db', columns: true }],
  ['from', { operand: 'db', columns: false }],
  ['join', { operand: 'db', columns: false }],
  ['group', { operand: 'db', columns: true }],
  ['order', { operand: 'db', columns: true }],
  ['update', { operand: 'db', columns: false }],
  ['insert', { operand: 'db', columns: false }],
  ['modify', { operand: 'db', columns: false }],
  ['delete', { operand: 'db', columns: false }],
  ['into', { operand: 'abap', columns: false }],
  ['appending', { operand: 'abap', columns: false }],
  ['for', { operand: 'abap', columns: false }],
  ['up', { operand: 'abap', columns: false }],
  ['offset', { operand: 'abap', columns: false }],
  ['bypassing', { operand: 'db', columns: false }],
  ['%_hints', { operand: 'db', columns: false }],
  ['package', { operand: 'abap', columns: false }],
  ['connection', { operand: 'db', columns: false }],
  ['client', { operand: 'abap', columns: false }],
  ['using', { operand: 'abap', columns: false }],
  ['values', { operand: 'abap', columns: false }],
  ['where', { operand: 'cond', columns: true }],
  ['on', { operand: 'cond', columns: true }],
  ['having', { operand: 'cond', columns: true }],
  ['set', { operand: 'cond', columns: false }],
]);

/** The SQL clause introduced by this token, excluding CORRESPONDING FIELDS. */
function sqlClause(node: SyntaxNode, doc: Text) {
  if (node.name === 'SELECT') {
    return CLAUSES.get('select');
  }
  if (node.name !== 'Keyword' && node.name !== 'Identifier') {
    return undefined;
  }
  const word = lowerText(node, doc);
  // The lexer treats percent-prefixed names, including the database hint, as identifiers.
  if (node.name === 'Identifier' && word !== '%_hints') {
    return undefined;
  }
  if (word === 'update' && isWord(prevOf(node), 'for', doc)) {
    return undefined;
  }
  if (word === 'fields' && isWord(prevOf(node), 'corresponding', doc)) {
    return undefined;
  }
  return CLAUSES.get(word);
}

const DML_FROM_ABAP = new Set(['update', 'insert', 'modify', 'delete']);

interface ClauseContext {
  operand: SqlClause;
  columns: boolean;
}

function nextClause(
  node: SyntaxNode,
  doc: Text,
  current: ClauseContext,
  fromIsAbap: boolean,
): ClauseContext {
  const clause = sqlClause(node, doc);
  if (!clause) {
    return current;
  }
  const word = lowerText(node, doc);
  if (word === 'from' && fromIsAbap) {
    return { operand: 'abap', columns: false };
  }
  if (word === 'into' && isWord(prevOf(node), 'insert', doc)) {
    return { operand: 'db', columns: false };
  }
  if (word === 'for') {
    const next = nextOf(node);
    if (isWord(next, 'update', doc)) {
      return { operand: 'db', columns: current.columns };
    }
    if (isWord(next, 'select', doc)) {
      return { operand: 'db', columns: false };
    }
  }
  return clause;
}

/** Completion and resolution share the same chain prefix and clause boundaries.
 * A comma in a chain resumes the clause at the colon, even after a set operator.
 */
export function scanSqlClauses(
  scope: SyntaxNode,
  doc: Text,
  until: number,
  onOperand?: (from: number, operand: SqlClause) => void,
) {
  const first = scopeFirstToken(scope);
  const head = first?.name === 'Keyword' ? lowerText(first, doc) : '';
  const fromIsAbap =
    first !== null && DML_FROM_ABAP.has(head) && !isWord(nextOf(first), 'from', doc);
  let current: ClauseContext = { operand: head === 'open' ? 'abap' : 'db', columns: false };
  let prefix: typeof current | undefined;
  let last: SyntaxNode | null = null;
  onOperand?.(scope.from, current.operand);
  for (let node = first; node && node.from < until; node = nextOf(node)) {
    last = node;
    if (node.name === ':') {
      prefix ??= current;
      continue;
    }
    const previous = current.operand;
    current = node.name === ',' && prefix ? prefix : nextClause(node, doc, current, fromIsAbap);
    if (previous !== current.operand) {
      onOperand?.(node.from, current.operand);
    }
  }
  return { columns: current.columns, last };
}

/** Open SQL set operators that combine query branches (`UNION`, `INTERSECT`, `EXCEPT`). */
export const SQL_SET_OPS = new Set(['union', 'intersect', 'except']);

/** Whether a token joins two branches of a query. */
export function isSqlSetOperator(node: SyntaxNode | null, doc: Text): boolean {
  return node?.name === 'Keyword' && SQL_SET_OPS.has(lowerText(node, doc));
}

/** Token names allowed as an Open SQL `AS <alias>` identifier (including contextual keywords). */
const ALIAS_TOKENS = new Set([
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
  ...SQL_SET_OPS,
]);

/** The first meaningful token inside a `Statement`, `BlockHeader`, or subquery `ParenGroup`. */
export function scopeFirstToken(scope: SyntaxNode): SyntaxNode | null {
  const first = scope.firstChild;
  if (!first) {
    return null;
  }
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
const isAsToken = (node: SyntaxNode | null, doc: Text): boolean =>
  !!node &&
  (node.name === 'Keyword' || node.name === 'Identifier') &&
  lowerText(node, doc) === 'as';

/** Reads an `AS <alias>` (or chained `AS:`) immediately after `node`. */
function readAliasAfter(node: SyntaxNode, doc: Text): string | SyntaxNode | undefined {
  const asKw = nextOf(node);
  const alias = isAsToken(asKw, doc) ? nextOf(asKw!) : null;
  if (!alias) {
    return undefined;
  }
  if (alias.name === ':') {
    return alias;
  }
  return ALIAS_TOKENS.has(alias.name) ? lowerText(alias, doc) : undefined;
}

/** Whether `table` can name a static database table/view in an Open SQL `FROM`/`JOIN` clause. */
function isTableToken(table: SyntaxNode, doc: Text): boolean {
  if (NAME_TOKENS.has(table.name)) {
    return true;
  }
  if (!ALIAS_TOKENS.has(table.name)) {
    return false;
  }
  return !NON_TABLE_KEYWORDS.has(lowerText(table, doc)) || isAsToken(nextOf(table), doc);
}

/**
 * Child source nodes inside a parenthesized Open SQL `FROM`/`JOIN` group:
 * - `null` for a subquery `( SELECT ... )` (caller should skip it),
 * - `[]` for a dynamic source `(lv_tab)` (caller should treat `group` itself as opaque),
 * - `[first, ...joins]` for a parenthesized join tree `( a JOIN b ... )`.
 */
function joinGroupChildren(group: SyntaxNode, doc: Text): SyntaxNode[] | null {
  const first = scopeFirstToken(group);
  if (!first || first.name === 'SELECT' || lowerText(first, doc) === 'select') {
    return null;
  }
  const joins: SyntaxNode[] = [];
  for (let child = first.nextSibling; child; child = child.nextSibling) {
    if (child.name !== 'Keyword' || lowerText(child, doc) !== 'join') {
      continue;
    }
    const next = nextOf(child);
    if (next) {
      joins.push(next);
    }
  }
  if (joins.length === 0 && first.name !== 'ParenGroup') {
    return [];
  }
  return [first, ...joins];
}

/** End anchor of an opaque Open SQL data source (`@itab[...]`, `@(...)`, or CTE `+cte`), or null. */
function opaqueSourceAnchor(node: SyntaxNode, doc: Text): SyntaxNode | null {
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

type SourceSummary = { kind: 'none' } | { kind: 'single'; table: string } | { kind: 'multiple' };

interface SqlSources {
  summary: SourceSummary;
  aliases: Map<string, string | null>;
  tables: Set<string>;
  hasDynamic: boolean;
  pending?: { colon: number; action: ChainPending };
}

/** An opaque source shadows outer aliases but cannot supply schema columns. */
function recordSource(
  anchor: SyntaxNode,
  table: string | null,
  sources: SqlSources,
  doc: Text,
): void {
  if (table === null) {
    sources.hasDynamic = true;
  } else {
    sources.summary =
      sources.summary.kind === 'none' ? { kind: 'single', table } : { kind: 'multiple' };
  }

  const alias = readAliasAfter(anchor, doc);
  if (typeof alias === 'string') {
    sources.aliases.set(alias, table);
  } else if (alias) {
    sources.pending = { colon: alias.from, action: { kind: 'alias', table } };
  } else if (table !== null) {
    sources.tables.add(table);
  }
}

function pushJoinGroup(
  group: SyntaxNode,
  stack: SyntaxNode[],
  sources: SqlSources,
  doc: Text,
): void {
  const children = joinGroupChildren(group, doc);
  if (!children) {
    return;
  }
  if (children.length === 0) {
    recordSource(group, null, sources, doc);
    return;
  }
  stack.push(...children);
}

/** Collects a table source or parenthesized join tree (skipping subqueries) into `sources`; returns true if consumed. */
function collectSqlSource(node: SyntaxNode | null, sources: SqlSources, doc: Text): boolean {
  if (!node) {
    return false;
  }
  let consumed = false;
  const stack: SyntaxNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.name === 'ParenGroup') {
      pushJoinGroup(cur, stack, sources, doc);
      consumed = true;
      continue;
    }
    const opaque = opaqueSourceAnchor(cur, doc);
    if (opaque) {
      recordSource(opaque, null, sources, doc);
      consumed = true;
      continue;
    }
    if (!isTableToken(cur, doc)) {
      continue;
    }
    // A parameterized CDS view carries its alias after the argument group.
    const after = nextOf(cur);
    const anchor = after?.name === 'ParenGroup' && cur.to === after.from ? after : cur;
    recordSource(anchor, lowerText(cur, doc), sources, doc);
    consumed = true;
  }
  return consumed;
}

/** Recover FROM tokenized as an identifier after an unfinished selector at the cursor. */
function sourceKeyword(child: SyntaxNode, from: number, doc: Text): string {
  if (child.name === 'Keyword') {
    return lowerText(child, doc);
  }
  if (child.name !== 'Identifier' || child.from < from || lowerText(child, doc) !== 'from') {
    return '';
  }
  const prev = prevOf(child);
  if (!prev || prev.to >= child.from) {
    return '';
  }
  const selector =
    prev.name === 'InterfaceSelector' ||
    (prev.name === 'Operator' && doc.sliceString(prev.from, prev.to) === '~');
  return selector ? 'from' : '';
}

function cloneSources(sources: SqlSources): SqlSources {
  return {
    summary: sources.summary,
    aliases: new Map(sources.aliases),
    tables: new Set(sources.tables),
    hasDynamic: sources.hasDynamic,
  };
}

function collectOrPendingSource(
  target: SyntaxNode | null,
  sources: SqlSources,
  doc: Text,
): SyntaxNode | null {
  if (target?.name === ':') {
    sources.pending = { colon: target.from, action: { kind: 'source' } };
    return null;
  }
  return collectSqlSource(target, sources, doc) ? target : null;
}

type ChainPending = { kind: 'none' } | { kind: 'source' } | { kind: 'alias'; table: string | null };

function applyChainPending(
  sep: SyntaxNode,
  pending: ChainPending,
  sources: SqlSources,
  doc: Text,
): SyntaxNode {
  const next = nextOf(sep);
  if (pending.kind === 'source' && next) {
    return collectSqlSource(next, sources, doc) ? next : sep;
  }
  if (pending.kind === 'alias' && next && ALIAS_TOKENS.has(next.name)) {
    sources.aliases.set(lowerText(next, doc), pending.table);
    return next;
  }
  return sep;
}

function emptySources(): SqlSources {
  return { summary: { kind: 'none' }, aliases: new Map(), tables: new Set(), hasDynamic: false };
}

/** The sources in one set operand or chained query, starting at `from`. */
export interface SqlSourceBranch {
  from: number;
  sources: SqlSources;
}

/** Collect sources in document order. Completion stops at the cursor's branch and recovers incomplete selectors. */
export function sqlSourceBranches(
  scope: SyntaxNode,
  doc: Text,
  cursor = Infinity,
): SqlSourceBranch[] {
  const branches: SqlSourceBranch[] = [];
  let sources = emptySources();
  let from = scope.from;
  let chain: { prefix: SqlSources; pending: ChainPending } | null = null;
  for (let child = scopeFirstToken(scope); child; child = child.nextSibling) {
    if (child.name === ':') {
      const pending =
        sources.pending?.colon === child.from
          ? sources.pending.action
          : ({ kind: 'none' } as const);
      chain = { prefix: cloneSources(sources), pending };
      child = applyChainPending(child, pending, sources, doc);
      continue;
    }
    const word = sourceKeyword(child, cursor, doc);
    const continuation = child.name === ',' ? chain : null;
    if (continuation || SQL_SET_OPS.has(word)) {
      if (child.from >= cursor) {
        break;
      }
      branches.push({ from, sources });
      from = child.to;
      if (continuation) {
        sources = cloneSources(continuation.prefix);
        child = applyChainPending(child, continuation.pending, sources, doc);
      } else {
        // A set operator starts a new query branch inside the current chain item.
        // The next chain comma still repeats everything before the colon.
        sources = emptySources();
      }
    } else if (word === 'from' || word === 'join') {
      child = collectOrPendingSource(nextOf(child), sources, doc) ?? child;
    }
  }
  branches.push({ from, sources });
  return branches;
}

/** Sources visible at the completion cursor, including any shared chain prefix. */
export function sqlSources(scope: SyntaxNode, pos: number, doc: Text): SqlSources {
  return sqlSourceBranches(scope, doc, pos).at(-1)!.sources;
}

/** A CTE cannot see the aliases of the query following its definition. */
export const isCteBody = (group: SyntaxNode, doc: Text): boolean => {
  const prev = prevOf(group);
  return prev !== null && lowerText(prev, doc) === 'as';
};
