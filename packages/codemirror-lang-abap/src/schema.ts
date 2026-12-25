import type {
  Completion,
  CompletionContext,
  CompletionResult,
  CompletionSource,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';

import { chainStart, partsOf } from './chains.ts';
import { abapCompletionPath, isNoCompletion } from './complete.ts';
import { hasVisibleName, membersAfter, terminalTypeName } from './resolve.ts';
import { type Place, placeAt } from './scope.ts';
import { lowerText, prevOf } from './siblings.ts';
import { type SqlPlace, sqlPlaceAt, visibleSources } from './sql-names.ts';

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
function toCompletion(item: string | Completion, defaultType: string): Completion | null {
  if (typeof item === 'string') return item ? { label: item, type: defaultType } : null;
  if (!item || typeof item.label !== 'string' || !item.label) return null;
  return item.type === undefined ? { ...item, type: defaultType } : item;
}

function normalizeEntries(
  items: readonly (string | Completion)[] | undefined,
  defaultType: string,
): Completion[] {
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

/** Whether a column can be typed at `place`. */
const takesColumn = ({ names }: SqlPlace): boolean => names === 'column' || names === 'either';

/** The place of a word that starts at `from`, if it is in an ABAP SQL statement. */
function sqlAt({ tree, doc }: Place, from: number): SqlPlace | undefined {
  const before = tokenBefore(tree, from);
  return before && before.name !== '.' ? sqlPlaceAt(tree, before, from, doc) : undefined;
}

/** The tables or columns that fit at `sql`. */
function sqlOptions(schema: NormalizedSchema, sql: SqlPlace): readonly Completion[] | undefined {
  if (sql.names === 'table') return schema.tableOptions;
  const [source, another] = sql.query?.sources ?? [];
  return takesColumn(sql) && !another ? schema.tables.get(source?.table ?? '') : undefined;
}

/**
 * What a name that starts at `pos` is in a declaration: a type after TYPE, data after LIKE (which
 * compares in ABAP SQL).
 */
function declaredAs(place: Place, pos: number): 'type' | 'data' | undefined {
  if (sqlAt(place, pos)) return undefined;
  for (let node = tokenBefore(place.tree, pos); node?.name === 'Keyword'; node = prevOf(node)) {
    const word = lowerText(node, place.doc);
    if (word === 'type') return 'type';
    if (word === 'like') return 'data';
    if (!TYPE_MODIFIERS.has(word)) return undefined;
  }
  return undefined;
}

/** Start offset of the selector chain ending right before `from`, using the syntax tree. */
function chainOrigin(tree: Tree, from: number): number {
  const before = tokenBefore(tree, from);
  if (!before) return from;
  const anchor = before.name === 'Operator' ? (before.prevSibling ?? before) : before;
  return chainStart(anchor).from;
}

const resultOf = (
  from: number,
  options: readonly Completion[] | undefined,
  validFor: RegExp,
): CompletionResult | null => (options?.length ? { from, options, validFor } : null);

/** Completes fields after `table~` / `alias~`, `table-` / `var-`, or `ref->` using the static schema. */
function completeSelector(
  schema: NormalizedSchema,
  place: Place,
  path: readonly string[],
  from: number,
): CompletionResult | null {
  const selector = path.at(-1);
  if (selector === '~' && path.length === 2)
    return resultOf(from, columnsOf(schema, place, path[0]!.toLowerCase(), from), VALID_MEMBER);
  if (selector !== '-' && selector !== '->') return null;
  return resultOf(from, selectorFields(schema, place, path, from), VALID_MEMBER);
}

/** The columns after `head~`, an alias or a table. */
function columnsOf(
  schema: NormalizedSchema,
  place: Place,
  head: string,
  from: number,
): readonly Completion[] | undefined {
  const sql = sqlAt(place, from);
  if (sql && !takesColumn(sql)) return undefined;
  const sources = visibleSources(sql?.query);
  const source = sources.find(({ name }) => name === head);
  if (source) return schema.tables.get(source.table ?? '');
  // It may be a source without a name (`(lv_tab)`, `@itab`), or an interface of the document.
  if (sources.some(({ name }) => !name) || place.global.declared.class.has(head)) return undefined;
  return schema.tables.get(head);
}

function typeDashFields(
  schema: NormalizedSchema,
  place: Place,
  path: readonly string[],
  namespace: 'type' | 'data',
): readonly Completion[] | undefined {
  if (membersAfter(place, path)?.length) return undefined;
  const head = path[0]!.toLowerCase();
  const target = terminalTypeName(place, path, namespace);
  if (target) return schema.tables.get(target);
  return path.length === 2 && !hasVisibleName(place, head, namespace)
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
    const namespace = declaredAs(place, chainOrigin(place.tree, from));
    if (namespace) return typeDashFields(schema, place, path, namespace);
  }
  // Document-declared structures and classes always win over schema tables.
  if (membersAfter(place, path)?.length) return undefined;
  const typeName = terminalTypeName(place, path);
  return typeName ? schema.tables.get(typeName) : undefined;
}

/** Completes plain words from the schema in `FROM`/`JOIN`, `TYPE`/`LIKE`, or single-table `SELECT`. */
function completePlain(
  schema: NormalizedSchema,
  place: Place,
  from: number,
): CompletionResult | null {
  const sql = sqlAt(place, from);
  if (sql) return resultOf(from, sqlOptions(schema, sql), VALID_PLAIN);
  const namespace = declaredAs(place, from);
  if (!namespace) return null;
  const options = schema.typeOptions.filter(
    ({ label }) => !hasVisibleName(place, label.toLowerCase(), namespace),
  );
  return resultOf(from, options, VALID_PLAIN);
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
      const parts = partsOf(path.name);
      const tail = parts.pop() ?? '';
      const dash = completeSelector(normalized, place, parts, context.pos - tail.length);
      if (dash) return dash;
    }
    if (!path.name && !context.explicit) return null;
    return completePlain(normalized, place, context.pos - path.name.length);
  };
}
