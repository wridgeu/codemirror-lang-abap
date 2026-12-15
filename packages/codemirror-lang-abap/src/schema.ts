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

const VALID_WORD = /^[\w%$/~]*$/u;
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
  'as',
  'up',
  'package',
  'connection',
  'for',
]);

const normalizedCache = new WeakMap<AbapSchema, NormalizedSchema>();

function toCompletion(item: string | Completion, defaultType: string): Completion {
  if (typeof item === 'string') return { label: item, type: defaultType };
  return item.type === undefined ? { ...item, type: defaultType } : item;
}

function normalizeSchema(schema: AbapSchema): NormalizedSchema {
  const cached = normalizedCache.get(schema);
  if (cached) return cached;
  const tables = new Map<string, readonly Completion[]>();
  const tableOptions: Completion[] = [];
  const typeOptions: Completion[] = [];
  const seenTypes = new Set<string>();
  for (const [name, fields] of Object.entries(schema.tables ?? {})) {
    const key = name.toLowerCase();
    tables.set(
      key,
      fields.map((field) => toCompletion(field, 'property')),
    );
    tableOptions.push({ label: name, type: 'type', boost: 1 });
    if (!seenTypes.has(key)) {
      seenTypes.add(key);
      typeOptions.push({ label: name, type: 'type' });
    }
  }
  for (const item of schema.types ?? []) {
    const option = toCompletion(item, 'type');
    const key = option.label.toLowerCase();
    if (!seenTypes.has(key)) {
      seenTypes.add(key);
      typeOptions.push(option);
    }
  }
  const normalized: NormalizedSchema = { tables, tableOptions, typeOptions };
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

/** The enclosing `Statement` or `BlockHeader` around `pos`, if any. */
function enclosingStatement(tree: Tree, pos: number): SyntaxNode | null {
  for (let cur: SyntaxNode | null = tree.resolveInner(pos, -1); cur; cur = cur.parent) {
    if (cur.name === 'Statement' || cur.name === 'BlockHeader') return cur;
  }
  return null;
}

/** Whether `stmt` is a `SELECT` statement or `SELECT ... ENDSELECT` header. */
function isSelectStatement(stmt: SyntaxNode | null, doc: Text): stmt is SyntaxNode {
  const first = stmt?.firstChild ?? null;
  return first !== null && (first.name === 'SELECT' || isWord(first, 'select', doc));
}

interface SqlSources {
  tables: string[];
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
  const tables: string[] = [];
  const seen = new Set<string>();
  const aliases = new Map<string, string>();
  for (let child = stmt.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'Keyword') continue;
    const word = lowerText(child, doc);
    if (word !== 'from' && word !== 'join') continue;
    const entry = readSqlSource(child, doc);
    if (!entry) continue;
    if (!seen.has(entry.table)) {
      seen.add(entry.table);
      tables.push(entry.table);
    }
    if (entry.alias) aliases.set(entry.alias, entry.table);
  }
  return { tables, aliases };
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

/** Whether `prev` is `FROM` or `JOIN` introducing a database table (not `INHERITING FROM`). */
function isTableContext(prev: SyntaxNode | null, doc: Text): boolean {
  if (prev?.name !== 'Keyword') return false;
  const word = lowerText(prev, doc);
  if (word === 'join') return true;
  return word === 'from' && !isWord(prevOf(prev), 'inheriting', doc);
}

/** Whether `prev` sits in a `TYPE` or `LIKE` type-name position (`TYPE t`, `TYPE TABLE OF t`). */
function isTypeContext(prev: SyntaxNode | null, doc: Text): boolean {
  for (let cur = prev; cur?.name === 'Keyword'; cur = prevOf(cur)) {
    const word = lowerText(cur, doc);
    if (word === 'type' || word === 'like') return true;
    if (!TYPE_MODIFIERS.has(word)) return false;
  }
  return false;
}

/** Updates whether `child` enters or leaves a SELECT clause that takes unqualified column names. */
function stepSqlClause(child: SyntaxNode, current: boolean, doc: Text): boolean {
  if (child.name === 'SELECT') return true;
  if (child.name !== 'Keyword') return current;
  const word = lowerText(child, doc);
  if (SQL_FIELD_CLAUSES.has(word)) return true;
  return SQL_NON_FIELD_CLAUSES.has(word) ? false : current;
}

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
  return inFieldClause && last?.name !== 'HostMarker' && last?.name !== 'HostExpression';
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
  // Document-declared structures and classes always win over schema tables.
  if (membersAfter(place, path)?.length) return null;
  const fields = dashFields(schema, place, path, from);
  return fields?.length ? { from, options: fields, validFor: VALID_WORD } : null;
}

function completeTilde(
  schema: NormalizedSchema,
  place: Place,
  head: string,
  from: number,
): CompletionResult | null {
  const stmt = enclosingStatement(place.tree, from);
  const target = isSelectStatement(stmt, place.doc)
    ? (sqlSources(stmt, place.doc).aliases.get(head) ?? head)
    : head;
  // Do not shadow a document-declared interface outside a resolved SQL alias.
  if (target === head && place.global.declared.class.has(head)) return null;
  const fields = schema.tables.get(target);
  return fields?.length ? { from, options: fields, validFor: VALID_WORD } : null;
}

function dashFields(
  schema: NormalizedSchema,
  place: Place,
  path: readonly string[],
  from: number,
): readonly Completion[] | undefined {
  if (path.length === 2) {
    const startPos = from - path[0]!.length - 1;
    if (isTypeContext(tokenBefore(place.tree, startPos), place.doc)) {
      return schema.tables.get(path[0]!.toLowerCase());
    }
  }
  const typeName = terminalTypeName(place, path);
  return typeName ? schema.tables.get(typeName) : undefined;
}

/** Completes plain words from the schema in `FROM`/`JOIN`, `TYPE`/`LIKE`, or single-table `SELECT`. */
function completePlain(
  schema: NormalizedSchema,
  place: Place,
  from: number,
): CompletionResult | null {
  const prev = tokenBefore(place.tree, from);
  if (isTableContext(prev, place.doc)) {
    return schema.tableOptions.length
      ? { from, options: schema.tableOptions, validFor: VALID_WORD }
      : null;
  }
  if (isTypeContext(prev, place.doc)) {
    const options = schema.typeOptions.filter((option) => {
      const key = option.label.toLowerCase();
      return !place.global.declared.type.has(key) && !place.local?.declared.type.has(key);
    });
    return options.length ? { from, options, validFor: VALID_WORD } : null;
  }
  const stmt = enclosingStatement(place.tree, from);
  if (!isSelectStatement(stmt, place.doc) || !isSqlFieldClause(stmt, from, place.doc)) return null;
  const { tables } = sqlSources(stmt, place.doc);
  if (tables.length !== 1) return null;
  const fields = schema.tables.get(tables[0]!);
  return fields?.length ? { from, options: fields, validFor: VALID_WORD } : null;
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
