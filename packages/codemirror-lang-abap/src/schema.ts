import type {
  Completion,
  CompletionContext,
  CompletionResult,
  CompletionSource,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

import { chainStart, partsOf } from './chains.ts';
import { abapCompletionPath, isNoCompletion } from './complete.ts';
import { takesType } from './references.ts';
import { distinct, hasVisibleName, membersAfter, terminalTypeName } from './resolve.ts';
import { type Place, placeAt } from './scope.ts';
import { isWord, lowerText, meaningful, prevOf } from './siblings.ts';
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

/** A schema as completion asks it. */
interface NormalizedSchema {
  /** The fields of each table, by its name in lower case. */
  readonly tables: ReadonlyMap<string, readonly Completion[]>;
  /** What fits where ABAP SQL names a table. */
  readonly tableOptions: readonly Completion[];
  /** What fits where a declaration names a type: tables too. */
  readonly typeOptions: readonly Completion[];
}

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

function normalizeSchema(schema: AbapSchema): NormalizedSchema {
  const tables = new Map<string, readonly Completion[]>();
  const tableOptions: Completion[] = [];
  const typeOptions: Completion[] = [];
  for (const [label, fields] of Object.entries(schema.tables ?? {})) {
    const key = label.toLowerCase();
    if (!key || tables.has(key)) continue;
    tables.set(key, normalizeEntries(fields, 'property'));
    tableOptions.push({ label, type: 'type', boost: 1 });
    typeOptions.push({ label, type: 'type' });
  }
  return {
    tables,
    tableOptions,
    typeOptions: distinct([...typeOptions, ...normalizeEntries(schema.types, 'type')]),
  };
}

/** Whether `pos` is in native SQL or an AMDP method's SQLScript, also where SQL is nested in it. */
function inEmbeddedSql(tree: Tree, pos: number): boolean {
  let node: SyntaxNode | null = tree.resolve(pos, -1);
  while (node && node.name !== 'ExecSqlBlock' && node.name !== 'SqlScript') node = node.parent;
  return node !== null;
}

/** The last token before `pos` that is no comment or pragma, else the node around `pos`. */
function tokenBefore(tree: Tree, pos: number): SyntaxNode {
  let token = tree.resolveInner(pos, -1);
  // After a blank it is the node the blank is in: the statement before may not be finished.
  let last: SyntaxNode | null = token;
  while (last) {
    token = last;
    last = meaningful(token.childBefore(pos), false);
  }
  return token;
}

/** Where completion is asked for. */
interface Spot {
  place: Place;
  /** The token before the name typed so far. */
  before: SyntaxNode;
  /** What names are there in ABAP SQL. */
  sql: SqlPlace | undefined;
}

/** Whether a column can be typed at `sql`. */
const takesColumn = ({ names }: SqlPlace): boolean => names === 'column' || names === 'either';

// What stands between TYPE or LIKE and the name of a type.
const TYPE_MODIFIERS = new Set(
  'table standard sorted hashed any index line range ref of to'.split(' '),
);

/** What a name after `node` is in a declaration: a type after TYPE, data after LIKE. */
function declaredAfter(node: SyntaxNode | null, doc: Text): 'type' | 'data' | undefined {
  let word = node;
  while (word?.name === 'Keyword' && TYPE_MODIFIERS.has(lowerText(word, doc))) word = prevOf(word);
  if (isWord(word, 'type', doc)) return takesType(word!, doc) ? 'type' : undefined;
  // `MESSAGE a TYPE b DISPLAY LIKE c` declares nothing.
  return isWord(word, 'like', doc) && !isWord(prevOf(word!), 'display', doc) ? 'data' : undefined;
}

/** What a name alone can be: a table or a column of the only source in ABAP SQL, else a type. */
function plainOptions(
  { tables, tableOptions, typeOptions }: NormalizedSchema,
  { place, before, sql }: Spot,
): readonly Completion[] | undefined {
  if (sql?.names === 'table') return tableOptions;
  if (sql) {
    const sources = sql.query?.sources;
    return takesColumn(sql) && sources?.length === 1 ? tables.get(sources[0]!.table!) : undefined;
  }
  const namespace = declaredAfter(before, place.doc);
  return (
    namespace &&
    typeOptions.filter(({ label }) => !hasVisibleName(place, label.toLowerCase(), namespace))
  );
}

/** The columns after `name~`, an alias or a table. */
function columnsOf(
  { tables }: NormalizedSchema,
  { place, sql }: Spot,
  name: string,
): readonly Completion[] | undefined {
  if (!sql || !takesColumn(sql)) return undefined;
  const sources = visibleSources(sql.query);
  const source = sources.find((one) => one.name === name);
  if (source) return tables.get(source.table!);
  // It may be a source without a name (`(lv_tab)`, `@itab`), or an interface of the document.
  if (sources.some((one) => !one.name) || place.global.declared.class.has(name)) return undefined;
  return tables.get(name);
}

/** The fields after `wa-`, `ref->` or, in a declaration, `mara-`. */
function fieldsAfter(
  { tables }: NormalizedSchema,
  { place, before, sql }: Spot,
  path: readonly string[],
): readonly Completion[] | undefined {
  // Structures and classes of the document win over the schema's tables.
  if (membersAfter(place, path)?.length) return undefined;
  // In ABAP SQL LIKE compares.
  const namespace = sql ? undefined : declaredAfter(prevOf(chainStart(before)), place.doc);
  const type = terminalTypeName(place, path, namespace);
  if (type) return tables.get(type);
  const [name, selector, more] = path;
  const isTable =
    namespace && selector === '-' && !more && !hasVisibleName(place, name!, namespace);
  return isTable ? tables.get(name!) : undefined;
}

/** What fits after `path`, the names and selectors before the name typed, in lower case. */
function optionsAfter(
  schema: NormalizedSchema,
  spot: Spot,
  path: readonly string[],
): readonly Completion[] | undefined {
  if (!path.length) return plainOptions(schema, spot);
  const isSource = path.length === 2 && path[1] === '~';
  return isSource ? columnsOf(schema, spot, path[0]!) : fieldsAfter(schema, spot, path);
}

// The options fit until a selector is typed: what follows it is another question.
const VALID = /^[\w%$/]*$/u;

/**
 * A completion source that offers ABAP Dictionary tables, fields and types from a static
 * {@link AbapSchema}. Document-declared structures and types win over schema entries.
 *
 * Pass `schema` to `abap({ schema })`, or register this source directly via
 * `abapLanguage.data.of({ autocomplete: abapSchemaCompletionSource(schema) })`.
 */
export function abapSchemaCompletionSource(schema: AbapSchema): CompletionSource {
  const normalized = normalizeSchema(schema ?? {});
  return (context: CompletionContext): CompletionResult | null => {
    const { state, pos } = context;
    const tree = syntaxTree(state);
    if (isNoCompletion(context, tree) || inEmbeddedSql(tree, pos)) return null;
    const typed = abapCompletionPath(context);
    if (!typed) return null;
    // A dash that may go on a keyword (`line-` for LINE-COUNT) selects a component here.
    const path = [...typed.path, ...partsOf(typed.name)].map((part) => part.toLowerCase());
    const name = path.pop()!;
    if (!name && !path.length && !context.explicit) return null;
    const from = pos - name.length;
    const before = tokenBefore(tree, from);
    // After the period the statement is over.
    const sql = before.name === '.' ? undefined : sqlPlaceAt(tree, before, from, state.doc);
    const spot = { place: placeAt(tree, pos, state.doc), before, sql };
    const options = optionsAfter(normalized, spot, path);
    return options?.length ? { from, options, validFor: VALID } : null;
  };
}
