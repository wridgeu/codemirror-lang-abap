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
import { membersAfter, terminalTypeName } from './resolve.ts';
import { isWord, lowerText, type Place, placeAt } from './scope.ts';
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
const SQL_FIELD_CLAUSES = new Set(['select', 'fields', 'where', 'order', 'group', 'having']);
const SQL_NON_FIELD_CLAUSES = new Set([
  'from',
  'join',
  'into',
  'appending',
  'up',
  'package',
  'connection',
  'for',
]);

const normalizedCache = new WeakMap<AbapSchema, NormalizedSchema>();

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
  const cached = normalizedCache.get(schema);
  if (cached) return cached;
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
  const normalized: NormalizedSchema = {
    tables: out.tables,
    tableOptions: out.tableOptions,
    typeOptions: out.typeOptions,
  };
  normalizedCache.set(schema, normalized);
  return normalized;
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

/** Whether `stmt` is a `SELECT` statement or `SELECT ... ENDSELECT` header. */
function isSelectStatement(stmt: SyntaxNode | null, doc: Text): boolean {
  const first = stmt?.firstChild ?? null;
  return first !== null && (first.name === 'SELECT' || isWord(first, 'select', doc));
}

/** Whether `stmt` is an Open SQL statement where `FROM` introduces a database table. */
function isSqlFromStatement(stmt: SyntaxNode | null, prev: SyntaxNode, doc: Text): boolean {
  if (!stmt) return false;
  if (isSelectStatement(stmt, doc)) return true;
  const first = stmt.firstChild;
  if (!first) return false;
  if (first.name === 'WITH' || isWord(first, 'with', doc)) return true;
  if (isWord(first, 'open', doc) && isWord(nextOf(first), 'cursor', doc)) return true;
  return isWord(first, 'delete', doc) && prevOf(prev)?.from === first.from;
}

interface SqlSources {
  sourceCount: number;
  singleTable: string | undefined;
  aliases: Map<string, string>;
}

/** Reads the table and optional `AS alias` following a `FROM` or `JOIN` keyword. */
function readSqlSource(keyword: SyntaxNode, doc: Text): { table: string; alias?: string } | null {
  const table = nextOf(keyword);
  if (!table || !NAME_TOKENS.has(table.name)) return null;
  const tableKey = lowerText(table, doc);
  const asKw = nextOf(table);
  const alias = isWord(asKw, 'as', doc) ? nextOf(asKw!) : null;
  return alias && NAME_TOKENS.has(alias.name)
    ? { table: tableKey, alias: lowerText(alias, doc) }
    : { table: tableKey };
}

/** Collects `FROM <table> [AS <alias>]` and `JOIN <table> [AS <alias>]` directly in a `SELECT`. */
function sqlSources(stmt: SyntaxNode, doc: Text): SqlSources {
  let sourceCount = 0;
  let singleTable: string | undefined;
  const aliases = new Map<string, string>();
  for (let child = stmt.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'Keyword') continue;
    const word = lowerText(child, doc);
    if (word !== 'from' && word !== 'join') continue;
    const entry = readSqlSource(child, doc);
    if (!entry) continue;
    sourceCount++;
    singleTable = sourceCount === 1 ? entry.table : undefined;
    if (entry.alias) aliases.set(entry.alias, entry.table);
  }
  return { sourceCount, singleTable, aliases };
}

/** The last meaningful token ending at or before `pos`. */
function tokenBefore(tree: Tree, pos: number): SyntaxNode | null {
  let node: SyntaxNode | null = tree.resolveInner(pos, -1);
  while (node.firstChild) {
    let child: SyntaxNode | null = node.lastChild;
    while (child && child.from >= pos) child = child.prevSibling;
    if (!child) break;
    node = child;
  }
  while (node && (node.to > pos || node.name === 'LineComment' || node.name === 'Pragma')) {
    node = node.prevSibling;
  }
  return node;
}

/** Whether `prev` is `FROM` or `JOIN` introducing a database table inside an Open SQL statement. */
function isTableContext(stmt: SyntaxNode | null, prev: SyntaxNode | null, doc: Text): boolean {
  if (prev?.name !== 'Keyword') return false;
  const word = lowerText(prev, doc);
  if (word === 'join') return true;
  return word === 'from' && isSqlFromStatement(stmt, prev, doc);
}

/** Whether `prev` sits in a `TYPE` or `LIKE` type-name position (`TYPE t`, `TYPE TABLE OF t`). */
function isTypeContext(prev: SyntaxNode | null, doc: Text): 'type' | 'like' | null {
  for (let cur = prev; cur?.name === 'Keyword'; cur = prevOf(cur)) {
    const word = lowerText(cur, doc);
    if (word === 'type' || word === 'like') return word;
    if (!TYPE_MODIFIERS.has(word)) return null;
  }
  return null;
}

/** Updates whether `child` enters or leaves a SELECT clause that takes unqualified column names. */
function stepSqlClause(child: SyntaxNode, current: boolean, doc: Text): boolean {
  if (child.name === 'SELECT') return true;
  if (child.name !== 'Keyword') return current;
  const word = lowerText(child, doc);
  if (SQL_FIELD_CLAUSES.has(word)) return true;
  return SQL_NON_FIELD_CLAUSES.has(word) ? false : current;
}

const blocksSqlField = (last: SyntaxNode | null, doc: Text): boolean =>
  isWord(last, 'as', doc) || last?.name === 'HostMarker' || last?.name === 'HostExpression';

/** Whether `from` inside a `SELECT` statement lies in a clause where unqualified columns are valid. */
function isSqlFieldClause(stmt: SyntaxNode, from: number, doc: Text): boolean {
  if (doc.sliceString(Math.max(0, from - 1), from) === '@') return false;
  let inFieldClause = false;
  let last: SyntaxNode | null = null;
  for (let child = stmt.firstChild; child && child.from < from; child = child.nextSibling) {
    if (child.name === 'LineComment' || child.name === 'Pragma') continue;
    last = child;
    inFieldClause = stepSqlClause(child, inFieldClause, doc);
  }
  return inFieldClause && !blocksSqlField(last, doc);
}

/** Completes fields after `table~` / `alias~` or `table-` / `var-` using the static schema. */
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
  if (selector !== '-') return null;
  const fields = dashFields(schema, place, path, from);
  return fields?.length ? { from, options: fields, validFor: VALID_MEMBER } : null;
}

function completeTilde(
  schema: NormalizedSchema,
  place: Place,
  head: string,
  from: number,
): CompletionResult | null {
  const stmt = enclosingStatement(place.tree, from);
  const target =
    stmt && isSelectStatement(stmt, place.doc)
      ? (sqlSources(stmt, place.doc).aliases.get(head) ?? head)
      : head;
  // Do not shadow a document-declared interface outside a resolved SQL alias.
  if (target === head && place.global.declared.class.has(head)) return null;
  const fields = schema.tables.get(target);
  return fields?.length ? { from, options: fields, validFor: VALID_MEMBER } : null;
}

const isDeclaredType = (place: Place, key: string): boolean =>
  place.global.declared.type.has(key) || place.local?.declared.type.has(key) === true;

function typeDashFields(
  schema: NormalizedSchema,
  place: Place,
  path: readonly string[],
  kind: 'type' | 'like',
): readonly Completion[] | undefined {
  const head = path[0]!.toLowerCase();
  if (kind === 'type') {
    if (isDeclaredType(place, head)) {
      const target = terminalTypeName(place, path, 'type');
      return target ? schema.tables.get(target) : undefined;
    }
    return schema.tables.get(head);
  }
  if (membersAfter(place, path)?.length) return undefined;
  const target = terminalTypeName(place, path, 'data');
  return target ? schema.tables.get(target) : schema.tables.get(head);
}

function dashFields(
  schema: NormalizedSchema,
  place: Place,
  path: readonly string[],
  from: number,
): readonly Completion[] | undefined {
  if (path.length === 2) {
    const startPos = from - path[0]!.length - 1;
    const typeKind = isTypeContext(tokenBefore(place.tree, startPos), place.doc);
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

/** Completes plain words from the schema in `FROM`/`JOIN`, `TYPE`/`LIKE`, or single-table `SELECT`. */
function completePlain(
  schema: NormalizedSchema,
  place: Place,
  from: number,
): CompletionResult | null {
  const prev = tokenBefore(place.tree, from);
  const stmt = enclosingStatement(place.tree, from, prev);
  if (isTableContext(stmt, prev, place.doc)) return plainResult(from, schema.tableOptions);
  if (isTypeContext(prev, place.doc)) {
    return plainResult(
      from,
      schema.typeOptions.filter((option) => !isDeclaredType(place, option.label.toLowerCase())),
    );
  }
  if (!stmt || !isSelectStatement(stmt, place.doc) || !isSqlFieldClause(stmt, from, place.doc))
    return null;
  const { sourceCount, singleTable } = sqlSources(stmt, place.doc);
  return sourceCount === 1 && singleTable
    ? plainResult(from, schema.tables.get(singleTable))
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
  const normalized = normalizeSchema(schema);
  return (context: CompletionContext): CompletionResult | null => {
    const tree = syntaxTree(context.state);
    if (isNoCompletion(context, tree) || inEmbeddedSql(tree.resolveInner(context.pos, -1)))
      return null;
    const path = abapCompletionPath(context);
    if (!path) return null;
    const from = context.pos - path.name.length;
    const place = placeAt(tree, context.pos, context.state.doc);
    if (path.path.length) return completeSelector(normalized, place, path.path, from);
    if (!path.name && !context.explicit) return null;
    return completePlain(normalized, place, from);
  };
}
