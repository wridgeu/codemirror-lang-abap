import type {
  Completion,
  CompletionContext,
  CompletionResult,
  CompletionSource,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

import { abapCompletionPath, isNoCompletion } from './complete.ts';
import { NAME_TOKENS } from './nodes.ts';
import { hasVisibleName, membersAfter, SELECTOR_PATTERN, terminalTypeName } from './resolve.ts';
import { chainEnd, chainStart, isWord, lowerText, type Place, placeAt } from './scope.ts';
import { nextOf, prevOf } from './siblings.ts';

/**
 * Static ABAP Dictionary metadata for completion: database tables, views or structures with their
 * fields, and standalone DDIC types (data elements, table types).
 */
export interface AbapSchema {
  /** Database tables, views or structures keyed by name, each listing its field names or completions. */
  readonly tables?: Readonly<Record<string, readonly (string | Completion)[]>>;
  /** Standalone DDIC types (data elements, table types) offered in `TYPE` / `LIKE` positions. */
  readonly types?: readonly (string | Completion)[];
}

interface NormalizedSchema {
  readonly tables: ReadonlyMap<string, readonly Completion[]>;
  readonly tableOptions: readonly Completion[];
  readonly typeOptions: readonly Completion[];
}

// Plain words exclude `~` so typing `alias~` triggers a fresh query with `from` after `~`.
const VALID_PLAIN = /^[\w%$/]*$/u;
const VALID_MEMBER = /^[\w%$/~]*$/u;
const TYPE_MODIFIERS = new Set([
  'table',
  'standard',
  'sorted',
  'hashed',
  'any',
  'index',
  'line',
  'range',
  'ref',
  'of',
  'to',
]);
const SQL_FIELD_CLAUSES = new Set(['select', 'fields', 'where', 'on', 'order', 'group', 'having']);
const SQL_NON_FIELD_CLAUSES = new Set([
  'from',
  'join',
  'into',
  'appending',
  'up',
  'package',
  'connection',
  'for',
  'using',
  'client',
]);

function toCompletion(item: unknown, defaultType: string): Completion | null {
  if (typeof item === 'string') return item ? { label: item, type: defaultType } : null;
  if (typeof item !== 'object' || item === null) return null;
  const candidate = item as Partial<Completion>;
  if (typeof candidate.label !== 'string' || !candidate.label) return null;
  return candidate.type === undefined
    ? { ...(candidate as Completion), type: defaultType }
    : (candidate as Completion);
}

function normalizeEntries(items: unknown, defaultType: string): Completion[] {
  if (!Array.isArray(items)) return [];
  const result: Completion[] = [];
  for (const item of items) {
    const option = toCompletion(item, defaultType);
    if (option) result.push(option);
  }
  return result;
}

interface SchemaBuilder {
  tables: Map<string, readonly Completion[]>;
  tableOptions: Completion[];
  typeOptions: Completion[];
  seenTypes: Set<string>;
}

function normalizeTables(raw: AbapSchema['tables'], out: SchemaBuilder): void {
  if (!raw || typeof raw !== 'object') return;
  for (const [name, fields] of Object.entries(raw)) {
    const key = name.toLowerCase();
    if (!key || out.tables.has(key)) continue;
    out.tables.set(key, normalizeEntries(fields, 'property'));
    out.tableOptions.push({ label: name, type: 'type', boost: 1 });
    if (!out.seenTypes.has(key)) {
      out.seenTypes.add(key);
      out.typeOptions.push({ label: name, type: 'type' });
    }
  }
}

function normalizeSchema(schema: AbapSchema): NormalizedSchema {
  const out: SchemaBuilder = {
    tables: new Map(),
    tableOptions: [],
    typeOptions: [],
    seenTypes: new Set(),
  };
  normalizeTables(schema.tables, out);
  for (const option of normalizeEntries(schema.types, 'type')) {
    const key = option.label.toLowerCase();
    if (!out.seenTypes.has(key)) {
      out.seenTypes.add(key);
      out.typeOptions.push(option);
    }
  }
  return {
    tables: out.tables,
    tableOptions: out.tableOptions,
    typeOptions: out.typeOptions,
  };
}

/** Whether `node` sits inside an embedded native SQL or AMDP SQLScript body. */
function inEmbeddedSql(node: SyntaxNode): boolean {
  if (node.name === 'SqlScript') return true;
  for (let cur: SyntaxNode | null = node; cur; cur = cur.parent) {
    if (cur.name === 'BlockHeader') return false;
    if (cur.name === 'ExecSqlBlock') return true;
  }
  return false;
}

/** The first meaningful token inside a `SELECT` statement, header, or subquery `ParenGroup`. */
function selectFirstToken(scope: SyntaxNode): SyntaxNode | null {
  const first = scope.firstChild;
  if (!first) return null;
  return scope.name === 'ParenGroup' ? nextOf(first) : first;
}

/** Whether `scope` is a `SELECT` statement, `SELECT ... ENDSELECT` header, or subquery `ParenGroup`. */
const isOpenCursor = (first: SyntaxNode, doc: Text): boolean =>
  isWord(first, 'open', doc) && isWord(nextOf(first), 'cursor', doc);

const SQL_SET_OPS = new Set(['union', 'intersect', 'except']);

const canUnwrapQueryGroup = (first: SyntaxNode, doc: Text): boolean => {
  const after = nextOf(first);
  return (
    after?.name === ')' || (after?.name === 'Keyword' && SQL_SET_OPS.has(lowerText(after, doc)))
  );
};

const isUnwrappable = (cur: SyntaxNode | null, first: SyntaxNode | null, doc: Text): boolean =>
  cur?.name === 'ParenGroup' && first?.name === 'ParenGroup' && canUnwrapQueryGroup(first, doc);

function recordUnwrapped(
  memo: Map<number, SyntaxNode | null> | undefined,
  visited: readonly number[],
  cur: SyntaxNode | null,
  first: SyntaxNode | null,
): void {
  if (!memo) return;
  for (const from of visited) memo.set(from, first);
  if (cur?.name === 'ParenGroup') memo.set(cur.from, first);
}

function unwrapSelectFirst(
  scope: SyntaxNode | null,
  doc: Text,
  memo?: Map<number, SyntaxNode | null>,
): SyntaxNode | null {
  let cur = scope;
  let first = cur && selectFirstToken(cur);
  const visited: number[] = [];
  while (isUnwrappable(cur, first, doc)) {
    const cached = memo?.get(cur!.from);
    if (cached !== undefined) {
      first = cached;
      break;
    }
    visited.push(cur!.from);
    cur = first;
    first = selectFirstToken(cur!);
  }
  recordUnwrapped(memo, visited, cur, first);
  return first;
}

function isSelectScope(
  scope: SyntaxNode | null,
  doc: Text,
  memo?: Map<number, SyntaxNode | null>,
): boolean {
  const first = unwrapSelectFirst(scope, doc, memo);
  if (!first) return false;
  if (first.name === 'SELECT' || isWord(first, 'select', doc)) return true;
  return (
    scope!.name !== 'ParenGroup' &&
    (first.name === 'WITH' || isWord(first, 'with', doc) || isOpenCursor(first, doc))
  );
}

/** The enclosing `Statement` or `BlockHeader` around `pos` (falling back to `prev`'s parent at EOF). */
function enclosingStatement(
  tree: Tree,
  pos: number,
  prev: SyntaxNode | null = null,
): SyntaxNode | null {
  for (let cur: SyntaxNode | null = tree.resolveInner(pos, -1); cur; cur = cur.parent) {
    if (cur.name === 'Statement' || cur.name === 'BlockHeader') return cur;
  }
  for (let cur: SyntaxNode | null = prev; cur; cur = cur.parent) {
    if (cur.name === 'Statement' || cur.name === 'BlockHeader') return cur;
  }
  return null;
}

/** Whether `scope` is a `Statement` or `BlockHeader` already terminated by a `.` at or before `pos`. */
const isTerminatedBefore = (scope: SyntaxNode, pos: number): boolean =>
  (scope.name === 'Statement' || scope.name === 'BlockHeader') &&
  scope.lastChild?.name === '.' &&
  scope.lastChild.to <= pos;

const isStatementNode = (node: SyntaxNode): boolean =>
  node.name === 'Statement' || node.name === 'BlockHeader';

const isCteBody = (group: SyntaxNode, doc: Text): boolean => {
  const prev = prevOf(group);
  return prev !== null && lowerText(prev, doc) === 'as';
};

function isHostRooted(node: SyntaxNode | null): boolean {
  if (!node) return false;
  const root = chainStart(node);
  return root.name === 'HostVariable' || root.name === 'HostExpression';
}

const TRAILING_OFFSET_OPS = new Set(['+', '+<', '+<>', '+/', '+!']);

function isTrailingOffsetPlus(node: SyntaxNode, pos?: number, doc?: Text): boolean {
  if (pos === undefined || doc === undefined || node.name !== 'Operator') return false;
  const text = doc.sliceString(node.from, node.to);
  if (!TRAILING_OFFSET_OPS.has(text)) return false;
  if (node.to === pos) return true;
  if (text.length > 1 && node.from + 1 === pos) return true;
  return text === '+<>' && node.from + 2 === pos;
}

const isOffsetAdjacent = (sel: SyntaxNode, pos: number, doc?: Text): boolean =>
  sel.to === pos ||
  (doc !== undefined && sel.to + 1 === pos && doc.sliceString(sel.to, pos) === '!');

function isHostOffsetSelector(node: SyntaxNode | null, pos?: number, doc?: Text): boolean {
  if (!node) return false;
  const isOffset = node.name === 'OffsetSelector';
  if (!isOffset && !isTrailingOffsetPlus(node, pos, doc)) return false;
  if (isOffset && pos !== undefined && !isOffsetAdjacent(node, pos, doc)) return false;
  const base = node.prevSibling;
  return base !== null && base.to === node.from && isHostRooted(base);
}

function isHostChain(node: SyntaxNode | null, doc: Text): boolean {
  if (!node) return false;
  const root = chainStart(node);
  if (root.name === 'HostVariable' || root.name === 'HostExpression') return true;
  const sel = root.prevSibling;
  return sel !== null && isOffsetAdjacent(sel, root.from, doc) && isHostOffsetSelector(sel);
}

function isHostScopeBoundary(node: SyntaxNode, doc: Text): boolean {
  if (node.name === 'HostExpression') return true;
  if (node.name !== 'ParenGroup' && node.name !== 'BracketGroup') return false;
  const prev = node.prevSibling;
  return prev !== null && prev.to === node.from && isHostChain(prev, doc);
}

function collectSelectScopes(start: SyntaxNode | null, pos: number, doc: Text): SyntaxNode[] {
  const scopes: SyntaxNode[] = [];
  const memo = new Map<number, SyntaxNode | null>();
  for (let cur = start; cur; cur = cur.parent) {
    if (isHostScopeBoundary(cur, doc)) break;
    if (cur.name === 'ParenGroup') {
      if (isSelectScope(cur, doc, memo)) scopes.push(cur);
      if (isCteBody(cur, doc)) break;
    }
    if (isStatementNode(cur)) {
      if (!isTerminatedBefore(cur, pos) && isSelectScope(cur, doc, memo)) scopes.push(cur);
      break;
    }
  }
  return scopes;
}

/** Enclosing `SELECT` scopes from innermost subquery `ParenGroup` out to the `SELECT` statement. */
function enclosingSelectScopes(
  tree: Tree,
  pos: number,
  prev: SyntaxNode | null,
  doc: Text,
): SyntaxNode[] {
  const direct = collectSelectScopes(tree.resolveInner(pos, -1), pos, doc);
  if (direct.length) return direct;
  return prev?.name === '.' ? [] : collectSelectScopes(prev, pos, doc);
}

/** Whether `stmt` is an Open SQL statement where `FROM` introduces a database table. */
function isSqlFromStatement(
  stmt: SyntaxNode | null,
  selectScopes: readonly SyntaxNode[],
  prev: SyntaxNode,
  doc: Text,
): boolean {
  if (selectScopes.length > 0) return true;
  const first = stmt?.firstChild ?? null;
  if (!first) return false;
  if (first.name === 'WITH' || isWord(first, 'with', doc)) return true;
  return (
    isOpenCursor(first, doc) || (isWord(first, 'delete', doc) && prevOf(prev)?.from === first.from)
  );
}

type SourceSummary = { kind: 'none' } | { kind: 'single'; table: string } | { kind: 'multiple' };

interface SqlSources {
  summary: SourceSummary;
  aliases: Map<string, string | null>;
  tables: Set<string>;
  hasDynamic: boolean;
  pendingColon?: number;
  pending?: ChainPending;
}

const addSource = (summary: SourceSummary, table: string): SourceSummary =>
  summary.kind === 'none' ? { kind: 'single', table } : { kind: 'multiple' };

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

const isAsToken = (node: SyntaxNode | null, doc: Text): boolean =>
  !!node &&
  (node.name === 'Keyword' || node.name === 'Identifier') &&
  lowerText(node, doc) === 'as';

function readAliasAfter(node: SyntaxNode, doc: Text): string | SyntaxNode | undefined {
  const asKw = nextOf(node);
  const alias = isAsToken(asKw, doc) ? nextOf(asKw!) : null;
  if (!alias) return undefined;
  if (alias.name === ':') return alias;
  return ALIAS_TOKENS.has(alias.name) ? lowerText(alias, doc) : undefined;
}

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

function isTableToken(table: SyntaxNode, doc: Text): boolean {
  if (NAME_TOKENS.has(table.name)) return true;
  if (!ALIAS_TOKENS.has(table.name)) return false;
  return !NON_TABLE_KEYWORDS.has(lowerText(table, doc)) || isAsToken(nextOf(table), doc);
}

/** Reads a single table (with optional CDS parameter group) and optional `AS alias`. */
function readTableEntry(
  table: SyntaxNode,
  doc: Text,
): { table: string; alias?: string | SyntaxNode } | null {
  if (!isTableToken(table, doc)) return null;
  const after = nextOf(table);
  const anchor = after?.name === 'ParenGroup' && table.to === after.from ? after : table;
  const alias = readAliasAfter(anchor, doc);
  return alias ? { table: lowerText(table, doc), alias } : { table: lowerText(table, doc) };
}

function recordOpaqueSource(anchor: SyntaxNode, sources: SqlSources, doc: Text): void {
  sources.hasDynamic = true;
  const alias = readAliasAfter(anchor, doc);
  if (typeof alias === 'string') {
    sources.aliases.set(alias, null);
  } else if (alias) {
    sources.pendingColon = alias.from;
    sources.pending = { kind: 'alias', table: null };
  }
}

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

function pushJoinGroup(
  group: SyntaxNode,
  stack: SyntaxNode[],
  sources: SqlSources,
  doc: Text,
): void {
  const first = group.firstChild ? nextOf(group.firstChild) : null;
  if (!first || first.name === 'SELECT' || isWord(first, 'select', doc)) return;
  const joins: SyntaxNode[] = [];
  for (let child = first.nextSibling; child; child = child.nextSibling) {
    if (!isWord(child, 'join', doc)) continue;
    const next = nextOf(child);
    if (next) joins.push(next);
  }
  if (joins.length === 0 && first.name !== 'ParenGroup') {
    recordOpaqueSource(group, sources, doc);
    return;
  }
  stack.push(first, ...joins);
}

/** Collects a table source or parenthesized join tree (skipping subqueries) into `sources`; returns true if consumed. */
function collectSqlSource(node: SyntaxNode | null, sources: SqlSources, doc: Text): boolean {
  if (!node) return false;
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
      recordOpaqueSource(opaque, sources, doc);
      consumed = true;
      continue;
    }
    const entry = readTableEntry(cur, doc);
    if (!entry) continue;
    consumed = true;
    sources.summary = addSource(sources.summary, entry.table);
    if (typeof entry.alias === 'string') {
      sources.aliases.set(entry.alias, entry.table);
    } else if (entry.alias) {
      sources.pendingColon = entry.alias.from;
      sources.pending = { kind: 'alias', table: entry.table };
    } else {
      sources.tables.add(entry.table);
    }
  }
  return consumed;
}

/** `FROM` tokenized as `Identifier` after a space-separated incomplete `~` selector. */
function isRecoveredFrom(child: SyntaxNode, from: number, doc: Text): boolean {
  if (child.name !== 'Identifier' || child.from < from || lowerText(child, doc) !== 'from')
    return false;
  const prev = prevOf(child);
  if (!prev || prev.to >= child.from) return false;
  return (
    prev.name === 'InterfaceSelector' ||
    (prev.name === 'Operator' && doc.sliceString(prev.from, prev.to) === '~')
  );
}

function resetSources(sources: SqlSources): void {
  sources.summary = { kind: 'none' };
  sources.aliases.clear();
  sources.tables.clear();
  sources.hasDynamic = false;
}

function cloneSources(sources: SqlSources): SqlSources {
  return {
    summary: sources.summary,
    aliases: new Map(sources.aliases),
    tables: new Set(sources.tables),
    hasDynamic: sources.hasDynamic,
  };
}

function restoreSources(target: SqlSources, snapshot: SqlSources): void {
  target.summary = snapshot.summary;
  target.aliases = new Map(snapshot.aliases);
  target.tables = new Set(snapshot.tables);
  target.hasDynamic = snapshot.hasDynamic;
}

function collectOrPendingSource(
  target: SyntaxNode | null,
  sources: SqlSources,
  doc: Text,
): SyntaxNode | null {
  if (target?.name === ':') {
    sources.pendingColon = target.from;
    sources.pending = { kind: 'source' };
    return null;
  }
  return collectSqlSource(target, sources, doc) ? target : null;
}

function stepSqlSourceToken(
  child: SyntaxNode,
  from: number,
  sources: SqlSources,
  doc: Text,
): 'stop' | SyntaxNode {
  if (isRecoveredFrom(child, from, doc)) {
    return collectOrPendingSource(nextOf(child), sources, doc) ?? child;
  }
  if (child.name !== 'Keyword') return child;
  const word = lowerText(child, doc);
  if (SQL_SET_OPS.has(word)) {
    if (child.from >= from) return 'stop';
    resetSources(sources);
    return child;
  }
  if (word === 'from' || word === 'join') {
    return collectOrPendingSource(nextOf(child), sources, doc) ?? child;
  }
  return child;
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

/** Collects `FROM <table> [AS <alias>]` and `JOIN <table> [AS <alias>]` in the `SELECT` branch containing `from`. */
function sqlSources(scope: SyntaxNode, from: number, doc: Text): SqlSources {
  const sources: SqlSources = {
    summary: { kind: 'none' },
    aliases: new Map(),
    tables: new Set(),
    hasDynamic: false,
  };
  let chainPrefix: SqlSources | null = null;
  let pending: ChainPending = { kind: 'none' };
  for (let child = selectFirstToken(scope); child; child = child.nextSibling) {
    if (child.name === ':') {
      pending = sources.pendingColon === child.from ? sources.pending! : { kind: 'none' };
      chainPrefix = cloneSources(sources);
      child = applyChainPending(child, pending, sources, doc);
    } else if (child.name === ',' && chainPrefix !== null) {
      if (child.from >= from) break;
      restoreSources(sources, chainPrefix);
      child = applyChainPending(child, pending, sources, doc);
    } else {
      const res = stepSqlSourceToken(child, from, sources, doc);
      if (res === 'stop') break;
      child = res;
    }
  }
  return sources;
}

/** Descends to the rightmost child starting before `pos`. */
function descendBefore(node: SyntaxNode, pos: number): SyntaxNode {
  let cur = node;
  while (cur.firstChild) {
    let child: SyntaxNode | null = cur.lastChild;
    while (child && child.from >= pos) child = child.prevSibling;
    if (!child) break;
    cur = child;
  }
  return cur;
}

/** The last meaningful token ending at or before `pos`. */
function tokenBefore(tree: Tree, pos: number): SyntaxNode | null {
  let node: SyntaxNode | null = descendBefore(tree.resolveInner(pos, -1), pos);
  while (node && (node.to > pos || node.name === 'LineComment' || node.name === 'Pragma')) {
    node = node.prevSibling ? descendBefore(node.prevSibling, pos) : null;
  }
  return node;
}

/** Whether `prev` is `FROM` or `JOIN` introducing a database table inside an Open SQL statement. */
function isTableContext(
  stmt: SyntaxNode | null,
  selectScopes: readonly SyntaxNode[],
  prev: SyntaxNode | null,
  doc: Text,
): boolean {
  if (prev?.name !== 'Keyword') return false;
  const word = lowerText(prev, doc);
  if (word === 'join') return true;
  return word === 'from' && isSqlFromStatement(stmt, selectScopes, prev, doc);
}

const SQL_PREDICATE_HEADS = new Set(['select', 'with', 'update', 'delete']);

/** Whether `stmt` or `selectScopes` is an SQL statement where `LIKE` is a comparison predicate. */
function isSqlPredicateContext(
  stmt: SyntaxNode | null,
  selectScopes: readonly SyntaxNode[],
  doc: Text,
): boolean {
  if (selectScopes.length > 0) return true;
  const first = stmt?.firstChild ?? null;
  if (!first) return false;
  if (first.name === 'SELECT' || first.name === 'WITH' || isOpenCursor(first, doc)) return true;
  return first.name === 'Keyword' && SQL_PREDICATE_HEADS.has(lowerText(first, doc));
}

/** Whether `prev` sits in a `TYPE` or `LIKE` declaration-type position (not an SQL `LIKE` predicate). */
function isTypeContext(
  prev: SyntaxNode | null,
  stmt: SyntaxNode | null,
  selectScopes: readonly SyntaxNode[],
  doc: Text,
): 'type' | 'like' | null {
  for (let cur = prev; cur?.name === 'Keyword'; cur = prevOf(cur)) {
    const word = lowerText(cur, doc);
    if (word === 'type') return 'type';
    if (word === 'like') return isSqlPredicateContext(stmt, selectScopes, doc) ? null : 'like';
    if (!TYPE_MODIFIERS.has(word)) return null;
  }
  return null;
}

type SqlFieldClause = 'field' | 'nonField';

/** Updates whether `child` enters or leaves a SELECT clause that takes unqualified column names. */
function stepSqlClause(child: SyntaxNode, current: SqlFieldClause, doc: Text): SqlFieldClause {
  if (child.name === 'SELECT') return 'field';
  if (child.name !== 'Keyword') return current;
  const word = lowerText(child, doc);
  if (word === 'fields' && isWord(prevOf(child), 'corresponding', doc)) return current;
  if (word === 'for' && isWord(nextOf(child), 'update', doc)) return current;
  if (SQL_FIELD_CLAUSES.has(word)) return 'field';
  return SQL_NON_FIELD_CLAUSES.has(word) ? 'nonField' : current;
}

const blocksSqlField = (last: SyntaxNode | null, doc: Text): boolean =>
  isWord(last, 'as', doc) ||
  isWord(last, 'like', doc) ||
  last?.name === 'HostMarker' ||
  last?.name === 'HostExpression';

/** Whether `group` is a table-index `BracketGroup` rooted in a `@` host variable or `@<fs>`. */
function isHostBracket(group: SyntaxNode): boolean {
  const prev = group.prevSibling;
  if (!prev || prev.to !== group.from) return false;
  const root = chainStart(prev);
  return root.name === 'HostVariable' || root.name === 'HostExpression';
}

const isHostContextNode = (node: SyntaxNode, from: number): boolean =>
  node.name === 'HostExpression' ||
  (node.name === 'BracketGroup' && isHostBracket(node)) ||
  (node.name === 'ParenGroup' &&
    node.firstChild?.to === from &&
    node.prevSibling?.to !== node.from);

/** Whether `from` lies inside a `HostExpression` (`@( ... )`), host table index (`@t[ ... ]`), or tight dynamic `(var)`. */
function inHostExpression(tree: Tree, scope: SyntaxNode, from: number): boolean {
  for (
    let cur: SyntaxNode | null = tree.resolveInner(from, -1);
    cur && cur.from >= scope.from;
    cur = cur.parent
  ) {
    if (isHostContextNode(cur, from)) return true;
    if (cur.from === scope.from && cur.to === scope.to) break;
  }
  return false;
}

function scanClauseIn(
  container: SyntaxNode,
  from: number,
  initial: SqlFieldClause,
  doc: Text,
): { clause: SqlFieldClause; last: SyntaxNode | null } {
  let clause = initial;
  let chainClause: SqlFieldClause | null = null;
  let last: SyntaxNode | null = null;
  for (
    let child = selectFirstToken(container);
    child && child.from < from;
    child = child.nextSibling
  ) {
    if (child.name === 'LineComment' || child.name === 'Pragma') continue;
    last = child;
    if (child.name === ':') chainClause = clause;
    else if (child.name === ',' && chainClause !== null) clause = chainClause;
    else clause = stepSqlClause(child, clause, doc);
  }
  return { clause, last };
}

/** Whether `from` inside a `SELECT` scope lies in a clause where unqualified columns are valid. */
function isSqlFieldClause(
  scope: SyntaxNode,
  from: number,
  prev: SyntaxNode | null,
  place: Place,
): boolean {
  if (blocksSqlField(prev, place.doc) || inHostExpression(place.tree, scope, from)) return false;
  let { clause, last } = scanClauseIn(scope, from, 'nonField', place.doc);
  while (clause === 'nonField' && last?.name === 'ParenGroup' && last.to >= from) {
    ({ clause, last } = scanClauseIn(last, from, 'nonField', place.doc));
  }
  return clause === 'field' && !blocksSqlField(last, place.doc);
}

/** Resolves a `SELECT` alias from innermost subquery scope outward, falling back to `head`. */
type SqlAliasMatch =
  | { kind: 'resolved'; table: string }
  | { kind: 'fallback'; table: string }
  | null;

function resolveSqlAlias(
  scopes: readonly SyntaxNode[],
  head: string,
  from: number,
  doc: Text,
): SqlAliasMatch {
  let sawDynamic = false;
  for (const scope of scopes) {
    const sources = sqlSources(scope, from, doc);
    if (sources.aliases.has(head)) {
      const table = sources.aliases.get(head);
      return table ? { kind: 'resolved', table } : null;
    }
    if (sources.tables.has(head)) return { kind: 'resolved', table: head };
    if (sources.hasDynamic) sawDynamic = true;
  }
  return sawDynamic ? null : { kind: 'fallback', table: head };
}

/** Start offset of the selector chain ending right before `from`, using the syntax tree. */
function chainOrigin(tree: Tree, from: number): number {
  const before = tokenBefore(tree, from);
  if (!before) return from;
  const anchor = before.name === 'Operator' ? (before.prevSibling ?? before) : before;
  return chainStart(anchor).from;
}

/** Completes fields after `table~` / `alias~`, `table-` / `var-`, or `ref->` using the static schema. */
function completeSelector(
  schema: NormalizedSchema,
  place: Place,
  path: readonly string[],
  from: number,
): CompletionResult | null {
  const selector = path.at(-1);
  if (selector === '~' && path.length === 2) {
    return completeTilde(schema, place, path[0]!.toLowerCase(), from);
  }
  if (selector !== '-' && selector !== '->') return null;
  const fields = selectorFields(schema, place, path, from);
  return fields?.length ? { from, options: fields, validFor: VALID_MEMBER } : null;
}

function inAnyHostBoundary(tree: Tree, pos: number, doc: Text): boolean {
  for (let cur: SyntaxNode | null = tree.resolveInner(pos, -1); cur; cur = cur.parent) {
    if (isHostScopeBoundary(cur, doc)) return true;
  }
  return false;
}

const isHostTildeOrigin = (place: Place, origin: number, from: number): boolean =>
  place.doc.sliceString(origin, origin + 1) === '@' ||
  inAnyHostBoundary(place.tree, from, place.doc) ||
  isHostOffsetSelector(tokenBefore(place.tree, origin), origin, place.doc);

function completeTilde(
  schema: NormalizedSchema,
  place: Place,
  head: string,
  from: number,
): CompletionResult | null {
  const origin = chainOrigin(place.tree, from);
  if (isHostTildeOrigin(place, origin, from)) return null;
  const before = tokenBefore(place.tree, from);
  const scopes = enclosingSelectScopes(place.tree, from, before, place.doc);
  const inner = scopes[0];
  if (inner && !isSqlFieldClause(inner, origin, tokenBefore(place.tree, origin), place)) {
    return null;
  }
  const match = resolveSqlAlias(scopes, head, from, place.doc);
  if (!match) return null;
  // Do not shadow a document-declared interface outside a resolved SQL source.
  if (match.kind === 'fallback' && place.global.declared.class.has(head)) return null;
  const fields = schema.tables.get(match.table);
  return fields?.length ? { from, options: fields, validFor: VALID_MEMBER } : null;
}

function typeDashFields(
  schema: NormalizedSchema,
  place: Place,
  path: readonly string[],
  kind: 'type' | 'like',
): readonly Completion[] | undefined {
  if (membersAfter(place, path)?.length) return undefined;
  const ns = kind === 'type' ? 'type' : 'data';
  const head = path[0]!.toLowerCase();
  const target = terminalTypeName(place, path, ns);
  if (target) return schema.tables.get(target);
  return path.length === 2 && !hasVisibleName(place, head, ns)
    ? schema.tables.get(head)
    : undefined;
}

function selectorFields(
  schema: NormalizedSchema,
  place: Place,
  path: readonly string[],
  from: number,
): readonly Completion[] | undefined {
  if (path.at(-1) === '-') {
    const startPos = chainOrigin(place.tree, from);
    const prev = tokenBefore(place.tree, startPos);
    const stmt = enclosingStatement(place.tree, startPos, prev);
    const scopes = enclosingSelectScopes(place.tree, startPos, prev, place.doc);
    const typeKind = isTypeContext(prev, stmt, scopes, place.doc);
    if (typeKind) return typeDashFields(schema, place, path, typeKind);
  }
  // Document-declared structures and classes always win over schema tables.
  if (membersAfter(place, path)?.length) return undefined;
  const typeName = terminalTypeName(place, path);
  return typeName ? schema.tables.get(typeName) : undefined;
}

const plainResult = (
  from: number,
  options: readonly Completion[] | undefined,
): CompletionResult | null => (options?.length ? { from, options, validFor: VALID_PLAIN } : null);

const hasHostPrefix = (doc: Text, from: number): boolean =>
  doc.sliceString(Math.max(0, from - 1), from) === '@' ||
  doc.sliceString(Math.max(0, from - 2), from) === '@!';

const isHostPlainPrefix = (place: Place, prev: SyntaxNode | null, from: number): boolean =>
  hasHostPrefix(place.doc, from) ||
  isHostOffsetSelector(prev, from, place.doc) ||
  isHostOffsetSelector(place.tree.resolveInner(from, 1), from, place.doc) ||
  isHostOffsetSelector(place.tree.resolveInner(from, -1), from, place.doc);

/** Completes plain words from the schema in `FROM`/`JOIN`, `TYPE`/`LIKE`, or single-table `SELECT`. */
function completePlain(
  schema: NormalizedSchema,
  place: Place,
  from: number,
): CompletionResult | null {
  const prev = tokenBefore(place.tree, from);
  if (isHostPlainPrefix(place, prev, from)) return null;
  const stmt = enclosingStatement(place.tree, from, prev);
  const selectScopes = enclosingSelectScopes(place.tree, from, prev, place.doc);
  if (isTableContext(stmt, selectScopes, prev, place.doc))
    return plainResult(from, schema.tableOptions);
  const typeKind = isTypeContext(prev, stmt, selectScopes, place.doc);
  if (typeKind) {
    const ns = typeKind === 'type' ? 'type' : 'data';
    return plainResult(
      from,
      schema.typeOptions.filter((option) => !hasVisibleName(place, option.label.toLowerCase(), ns)),
    );
  }
  const inner = selectScopes[0];
  if (!inner || !isSqlFieldClause(inner, from, prev, place)) return null;
  const { summary, hasDynamic } = sqlSources(inner, from, place.doc);
  return !hasDynamic && summary.kind === 'single'
    ? plainResult(from, schema.tables.get(summary.table))
    : null;
}

/**
 * A completion source that offers ABAP Dictionary tables, fields and types from a static
 * {@link AbapSchema}. Document-declared structures and types win over schema entries.
 *
 * Pass `schema` to `abap({ schema })`, or register this source directly via
 * `abapLanguage.data.of({ autocomplete: abapSchemaCompletionSource(schema) })`.
 */
export function abapSchemaCompletionSource(schema: AbapSchema): CompletionSource {
  if (!schema || typeof schema !== 'object') return () => null;
  const normalized = normalizeSchema(schema);
  return (context: CompletionContext): CompletionResult | null => {
    const tree = syntaxTree(context.state);
    if (isNoCompletion(context, tree) || inEmbeddedSql(tree.resolve(context.pos, -1))) return null;
    const path = abapCompletionPath(context);
    if (!path) return null;
    const place = placeAt(tree, context.pos, context.state.doc);
    if (path.path.length)
      return completeSelector(normalized, place, path.path, context.pos - path.name.length);
    // Names matching a keyword prefix (`line-`, `top-`) may still select fields of a DDIC structure.
    if (path.name.includes('-')) {
      const parts = path.name.split(SELECTOR_PATTERN);
      const tail = parts.pop() ?? '';
      const dash = completeSelector(normalized, place, parts, context.pos - tail.length);
      if (dash) return dash;
    }
    if (!path.name && !context.explicit) return null;
    return completePlain(normalized, place, context.pos - path.name.length);
  };
}
