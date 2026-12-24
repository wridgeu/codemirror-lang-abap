import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

import { isStatementNode } from './nodes.ts';
import { chainEnd, chainStart, isWord, lowerText } from './scope.ts';
import { nextOf, prevOf } from './siblings.ts';
import {
  isSqlSetOperator,
  sqlSourceBranches,
  type SqlClause,
  sqlClause,
  type SqlSourceBranch,
  isCteBody,
  isHostNode,
  isOffsetAdjacent,
  scopeFirstToken,
} from './sql-context.ts';

interface SqlClauseSpan {
  from: number;
  clause: SqlClause;
}

interface ChainInfo {
  colonTo: number;
  branches: readonly { from: number; to: number }[];
}

interface SqlTreeCache {
  hostEscape: Map<number, boolean>;
  wholeHostEscape: Map<number, boolean>;
  chains: Map<number, ChainInfo | null>;
  clauses: Map<number, readonly SqlClauseSpan[]>;
  sources: Map<number, readonly SqlSourceBranch[]>;
  chainBounds: Map<number, { start: SyntaxNode; end: SyntaxNode }>;
}

interface SqlEnclosing {
  inner: SyntaxNode;
  outer: SyntaxNode;
}

const DYNAMIC_SQL_PREVS = new Set([
  'select',
  'single',
  'distinct',
  'fields',
  'from',
  'join',
  'where',
  'and',
  'or',
  'not',
  'by',
  'having',
  'set',
  'update',
  'insert',
  'modify',
  'delete',
  'connection',
]);

const SQL_COMPARE_OPS = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);
const SQL_COMPARE_WORDS = new Set([
  'eq',
  'ne',
  'lt',
  'le',
  'gt',
  'ge',
  'in',
  'like',
  'between',
  'is',
]);
const DML_FROM_ABAP = new Set(['update', 'insert', 'modify', 'delete']);
const DB_DML_ADDITIONS = new Set(['client', 'connection']);
const DB_DML_USING_NEXT = new Set(['client', 'clients', 'all']);

const sqlTreeCache = new WeakMap<Tree, SqlTreeCache>();

function sqlCacheFor(tree: Tree): SqlTreeCache {
  let cache = sqlTreeCache.get(tree);
  if (!cache) {
    cache = {
      hostEscape: new Map(),
      wholeHostEscape: new Map(),
      chains: new Map(),
      clauses: new Map(),
      sources: new Map(),
      chainBounds: new Map(),
    };
    sqlTreeCache.set(tree, cache);
  }
  return cache;
}

/** Cached `(start, end)` chain boundaries for `node` inside `tree`, avoiding repeated chain walks. */
function cachedChainBounds(tree: Tree, node: SyntaxNode): { start: SyntaxNode; end: SyntaxNode } {
  const map = sqlCacheFor(tree).chainBounds;
  const cached = map.get(node.from);
  if (cached) return cached;
  const bounds = { start: chainStart(node), end: chainEnd(node) };
  for (
    let cur: SyntaxNode | null = bounds.start;
    cur && cur.from <= bounds.end.from;
    cur = cur.nextSibling
  ) {
    map.set(cur.from, bounds);
  }
  return bounds;
}

/** Cached chain branch table for `scope`, or `null` when `scope` has no top-level `:`. */
function chainInfoOf(tree: Tree, scope: SyntaxNode): ChainInfo | null {
  const map = sqlCacheFor(tree).chains;
  const cached = map.get(scope.from);
  if (cached !== undefined) return cached;
  let colonTo = 0;
  let branchFrom = 0;
  const branches: { from: number; to: number }[] = [];
  for (let c = scope.firstChild; c; c = c.nextSibling) {
    if (c.name === ':' && colonTo === 0) {
      colonTo = c.to;
      branchFrom = c.to;
    } else if (c.name === ',' && colonTo > 0) {
      branches.push({ from: branchFrom, to: c.from });
      branchFrom = c.to;
    }
  }
  const info: ChainInfo | null =
    colonTo > 0 ? { colonTo, branches: [...branches, { from: branchFrom, to: scope.to }] } : null;
  map.set(scope.from, info);
  return info;
}

/** Last span starting at or before pos. Each sorted list includes the scope start. */
function spanAt<T extends { from: number }>(branches: readonly T[], pos: number): T {
  let lo = 0;
  let hi = branches.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (branches[mid]!.from <= pos) lo = mid;
    else hi = mid - 1;
  }
  return branches[lo]!;
}

/** Whether any `@` host-escape token occurs inside `outer` within `[from, to)` (or before `prefixEnd`). */
function scanHostEscapeRange(outer: SyntaxNode, from: number, to: number, prefixEnd = 0): boolean {
  const cur = outer.cursor();
  if (!cur.firstChild()) return false;
  do {
    if (cur.from >= to) break;
    if (isHostNode(cur.name) && (cur.from < prefixEnd || cur.from >= from)) return true;
  } while (cur.next());
  return false;
}

/** Whether `outer` uses `@` host escaping anywhere in the whole statement (used for DML classification). */
function hasAnyHostEscape(tree: Tree, outer: SyntaxNode): boolean {
  const map = sqlCacheFor(tree).wholeHostEscape;
  const cached = map.get(outer.from);
  if (cached !== undefined) return cached;
  const found = scanHostEscapeRange(outer, outer.from, outer.to);
  map.set(outer.from, found);
  return found;
}

/** Whether `outer` (or the active chained branch containing `pos`) uses `@` host escaping. */
function hasHostEscape(tree: Tree, outer: SyntaxNode, pos: number): boolean {
  const info = chainInfoOf(tree, outer);
  if (!info) return hasAnyHostEscape(tree, outer);
  const branch = spanAt(info.branches, pos);
  const map = sqlCacheFor(tree).hostEscape;
  const cached = map.get(branch.from);
  if (cached !== undefined) return cached;
  const found = scanHostEscapeRange(outer, branch.from, branch.to, info.colonTo);
  map.set(branch.from, found);
  return found;
}

function stepSelectClause(
  c: SyntaxNode,
  current: SqlClause,
  fromIsAbap: boolean,
  doc: Text,
): SqlClause {
  const clause = sqlClause(c, doc);
  if (!clause) return current;
  const w = lowerText(c, doc);
  if (w === 'from' && fromIsAbap) return 'abap';
  if (w === 'into' && isWord(prevOf(c), 'insert', doc)) return 'db';
  if (w === 'for') {
    const next = nextOf(c);
    if (isWord(next, 'select', doc) || isWord(next, 'update', doc)) return 'db';
  }
  return clause.operand;
}

/** Cached clause transition table for an Open SQL scope. */
function clauseSpansOf(tree: Tree, scope: SyntaxNode, doc: Text): readonly SqlClauseSpan[] {
  const map = sqlCacheFor(tree).clauses;
  const cached = map.get(scope.from);
  if (cached) return cached;
  const first = scopeFirstToken(scope);
  const headWord = first?.name === 'Keyword' ? lowerText(first, doc) : '';
  const fromIsAbap = DML_FROM_ABAP.has(headWord) && !isWord(nextOf(first!), 'from', doc);
  let clause: SqlClause = headWord === 'open' ? 'abap' : 'db';
  let colonClause: SqlClause | null = null;
  const spans: SqlClauseSpan[] = [{ from: scope.from, clause }];
  for (let c = first; c; c = c.nextSibling) {
    if (colonClause !== null && isSqlSetOperator(c, doc)) {
      colonClause = null;
    }
    if (c.name === ':' && colonClause === null) {
      colonClause = clause;
      continue;
    }
    const next: SqlClause =
      c.name === ',' && colonClause !== null
        ? colonClause
        : stepSelectClause(c, clause, fromIsAbap, doc);
    if (next !== clause) spans.push({ from: c.from, clause: (clause = next) });
  }
  map.set(scope.from, spans);
  return spans;
}

/** Active Open SQL clause kind (`db`, `abap`, or `cond`) at `pos` inside a query scope. */
function selectClauseAt(tree: Tree, scope: SyntaxNode, pos: number, doc: Text): SqlClause {
  // A clause keyword changes the interpretation of the tokens following it.
  return spanAt(clauseSpansOf(tree, scope, doc), pos - 1).clause;
}

/** Whether `first` is `INSERT/MODIFY/DELETE <table> [USING CLIENT|CLIENT|CONNECTION] FROM` (database DML). */
function isDbTableDml(tree: Tree, stmt: SyntaxNode, first: SyntaxNode, doc: Text): boolean {
  const target = nextOf(first);
  const after = target ? nextOf(target) : null;
  if (!after || after.name !== 'Keyword') return false;
  const word = lowerText(after, doc);
  if (DB_DML_ADDITIONS.has(word)) return true;
  if (word === 'using') {
    const next = nextOf(after);
    return next !== null && DB_DML_USING_NEXT.has(lowerText(next, doc));
  }
  if (word !== 'from') return false;
  return (
    isWord(first, 'insert', doc) ||
    isWord(nextOf(after), 'table', doc) ||
    hasAnyHostEscape(tree, stmt)
  );
}

/** Whether `first` begins a non-SELECT Open SQL statement (`WITH`, `OPEN CURSOR`, `UPDATE`, DB `INSERT`/`MODIFY`/`DELETE`). */
function isOtherSqlHead(tree: Tree, stmt: SyntaxNode, first: SyntaxNode, doc: Text): boolean {
  if (first.name === 'WITH' || isWord(first, 'with', doc) || isWord(first, 'update', doc))
    return true;
  if (isWord(first, 'open', doc)) return isWord(nextOf(first), 'cursor', doc);
  if (isWord(first, 'insert', doc))
    return isWord(nextOf(first), 'into', doc) || isDbTableDml(tree, stmt, first, doc);
  if (isWord(first, 'delete', doc))
    return isWord(nextOf(first), 'from', doc) || isDbTableDml(tree, stmt, first, doc);
  return isWord(first, 'modify', doc) && isDbTableDml(tree, stmt, first, doc);
}

/** Whether `cur` starts an Open SQL query or DML scope. */
function isSqlQueryScope(tree: Tree, cur: SyntaxNode, doc: Text): boolean {
  const first = scopeFirstToken(cur);
  if (!first) return false;
  if (first.name === 'SELECT' || isWord(first, 'select', doc)) return true;
  return cur.name !== 'ParenGroup' && isOtherSqlHead(tree, cur, first, doc);
}

const isSubqueryGroup = (tree: Tree, node: SyntaxNode, doc: Text): boolean =>
  node.name === 'ParenGroup' && isSqlQueryScope(tree, node, doc);

function isHostRooted(tree: Tree, node: SyntaxNode | null): boolean {
  if (!node) return false;
  const root = cachedChainBounds(tree, node).start;
  return root.name === 'HostVariable' || root.name === 'HostExpression';
}

/** Whether `node` is an offset operand attached via `OffsetSelector` (`+`) to a host chain. */
function isHostOffsetRoot(tree: Tree, node: SyntaxNode, doc: Text): boolean {
  const sel = node.prevSibling;
  if (!sel || sel.name !== 'OffsetSelector' || !isOffsetAdjacent(sel, node.from, doc)) return false;
  const base = sel.prevSibling;
  return base !== null && base.to === sel.from && isHostRooted(tree, base);
}

const isHostChainStart = (tree: Tree, head: SyntaxNode, doc: Text): boolean =>
  head.name === 'HostVariable' ||
  head.name === 'HostExpression' ||
  isHostOffsetRoot(tree, head, doc);

/** Whether `node` is a host expression, table-index `BracketGroup`, or substring length `ParenGroup`. */
function isHostBoundary(tree: Tree, node: SyntaxNode, doc: Text): boolean {
  if (node.name === 'HostExpression') return true;
  if (node.name !== 'BracketGroup' && node.name !== 'ParenGroup') return false;
  const prev = node.prevSibling;
  return (
    prev !== null &&
    prev.to === node.from &&
    isHostChainStart(tree, cachedChainBounds(tree, prev).start, doc)
  );
}

/** Innermost Open SQL scope and outermost enclosing SQL statement (outside host expressions/indexes). */
function enclosingSelect(tree: Tree, node: SyntaxNode, doc: Text): SqlEnclosing | null {
  let inner: SyntaxNode | null = null;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (isHostBoundary(tree, cur, doc)) return null;
    if (isStatementNode(cur)) {
      const scope = inner ?? (isSqlQueryScope(tree, cur, doc) ? cur : null);
      return scope ? { inner: scope, outer: cur } : null;
    }
    if (!inner && isSubqueryGroup(tree, cur, doc)) inner = cur;
  }
  return null;
}

const isDynamicClauseKeyword = (node: SyntaxNode | null, doc: Text): boolean =>
  node !== null &&
  (node.name === 'SELECT' ||
    (isWord(node, 'into', doc) && isWord(prevOf(node), 'insert', doc)) ||
    ((node.name === 'Keyword' || node.name === 'OperatorWord') &&
      DYNAMIC_SQL_PREVS.has(lowerText(node, doc))));

/** Whether `head..tail` is tightly parenthesized `(var)` as required for ABAP dynamic Open SQL. */
function isSoleParenChain(head: SyntaxNode, tail: SyntaxNode): boolean {
  const open = prevOf(head);
  const close = nextOf(tail);
  return (
    open?.name === '(' && close?.name === ')' && open.to === head.from && tail.to === close.from
  );
}

function isDynamicPrev(group: SyntaxNode, doc: Text): boolean {
  let cur = group;
  let prev = prevOf(cur);
  while (prev?.name === '(' && cur.parent?.name === 'ParenGroup') {
    cur = cur.parent;
    prev = prevOf(cur);
  }
  return isDynamicClauseKeyword(prev, doc);
}

/** Whether `next` is an SQL comparison operator/keyword marking `node` as a predicate LHS column. */
function isSqlCompareNext(next: SyntaxNode | null, doc: Text): boolean {
  const isNot =
    next !== null &&
    (next.name === 'OperatorWord' || next.name === 'Keyword') &&
    lowerText(next, doc) === 'not';
  const token = isNot ? nextOf(next) : next;
  if (!token) return false;
  if (token.name === 'Operator') return SQL_COMPARE_OPS.has(doc.sliceString(token.from, token.to));
  return (
    (token.name === 'OperatorWord' || token.name === 'Keyword') &&
    SQL_COMPARE_WORDS.has(lowerText(token, doc))
  );
}

/** Whether `node` is a dynamic Open SQL `(var)` operand (not `MAX( col )`, `IN ( col )`, or `( qty ) + 1`). */
function isDynamicSqlOperand(head: SyntaxNode, tail: SyntaxNode, doc: Text): boolean {
  const group = head.parent;
  if (group?.name !== 'ParenGroup' || group.prevSibling?.to === group.from) return false;
  if (!isSoleParenChain(head, tail) || !isDynamicPrev(group, doc)) return false;
  return !groupedColumn(head, tail, doc);
}

function isVisibleSqlQualifier(
  tree: Tree,
  scope: SqlEnclosing,
  head: SyntaxNode,
  doc: Text,
): boolean {
  const name = lowerText(head, doc);
  for (let cur: SyntaxNode | null = scope.inner; cur; cur = cur.parent) {
    if (cur === scope.inner || isSubqueryGroup(tree, cur, doc) || cur === scope.outer) {
      const cache = sqlCacheFor(tree).sources;
      let branches = cache.get(cur.from);
      if (!branches) {
        branches = sqlSourceBranches(cur, doc);
        cache.set(cur.from, branches);
      }
      const { aliases, tables } = spanAt(branches, head.from).sources;
      if (aliases.has(name) || tables.has(name)) return true;
    }
    if (cur === scope.outer || (cur.name === 'ParenGroup' && isCteBody(cur, doc))) break;
  }
  return false;
}

// A comparison or arithmetic operator can follow a parenthesized column, e.g.
// WHERE ( qty ) + 1 = total. A bare WHERE (condition) remains a dynamic operand.
function continuesSqlExpression(group: SyntaxNode, doc: Text): boolean {
  const after = nextOf(group);
  return after?.name === 'Operator' || isSqlCompareNext(after, doc);
}

/** Look through redundant parentheses only when they enclose the entire operand. */
function groupedColumn(start: SyntaxNode, end: SyntaxNode, doc: Text): boolean {
  while (
    start.parent?.name === 'ParenGroup' &&
    prevOf(start)?.name === '(' &&
    nextOf(end)?.name === ')'
  ) {
    const group = start.parent;
    if (continuesSqlExpression(group, doc)) {
      return true;
    }
    start = end = group;
  }
  return false;
}

const isSqlCondColumn = (
  tree: Tree,
  scope: SqlEnclosing,
  bounds: { start: SyntaxNode; end: SyntaxNode },
  doc: Text,
): boolean =>
  isSqlCompareNext(nextOf(bounds.end), doc) ||
  groupedColumn(bounds.start, bounds.end, doc) ||
  (bounds.start.nextSibling?.name === 'InterfaceSelector' &&
    bounds.start.nextSibling.nextSibling?.from === bounds.end.from &&
    isVisibleSqlQualifier(tree, scope, bounds.start, doc));

function activeSqlClause(tree: Tree, scope: SyntaxNode, node: SyntaxNode, doc: Text): SqlClause {
  const outer = selectClauseAt(tree, scope, node.from, doc);
  if (outer !== 'db') return outer;
  const groups: SyntaxNode[] = [];
  for (let cur = node.parent; cur && cur !== scope; cur = cur.parent) {
    if (cur.name === 'ParenGroup') groups.push(cur);
  }
  for (let i = groups.length - 1; i >= 0; i--) {
    const innerClause = selectClauseAt(tree, groups[i]!, node.from, doc);
    if (innerClause !== 'db') return innerClause;
  }
  return 'db';
}

/** Whether `node` is an unescaped Open SQL column, table, or alias rather than an ABAP name. */
export function isOpenSqlName(tree: Tree, node: SyntaxNode, doc: Text): boolean {
  if (node.parent?.name === 'InlineDeclaration') return false;
  const scope = enclosingSelect(tree, node, doc);
  if (!scope) return false;
  const bounds = cachedChainBounds(tree, node);
  if (isHostChainStart(tree, bounds.start, doc)) return false;
  if (isDynamicSqlOperand(bounds.start, bounds.end, doc)) return false;
  const clause = activeSqlClause(tree, scope.inner, node, doc);
  if (clause === 'db') return true;
  if (clause !== 'cond') return false;
  return hasHostEscape(tree, scope.outer, node.from) || isSqlCondColumn(tree, scope, bounds, doc);
}
