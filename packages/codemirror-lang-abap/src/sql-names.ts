// What the names in ABAP SQL are: a statement mixes those of the database (columns, tables,
// aliases) with those of the program (`@lv`, `INTO wa`). Only the program's are looked up in the
// document, and completion offers a schema's tables and columns for the database's. A statement is
// read once, clause by clause, into its places: the stretches in which names are of one kind.
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

import { kept } from './kept.ts';
import { isStatementNode, KEYWORD, spanAt } from './nodes.ts';
import { isWord, lowerText, nextOf, unchained } from './siblings.ts';

/** What a name is, by where it stands in ABAP SQL. */
export type SqlName =
  /** A column, or the source before its `~`. */
  | 'column'
  /** A table or view. */
  | 'table'
  /** Another name of the database or the query: an alias, a connection, the table a change is made to. */
  | 'other'
  /** A name of the program. */
  | 'abap'
  /**
   * In a condition of a statement without `@`, where nothing compares it: a name of the program
   * (`lv` of `WHERE col = lv`), though a column may yet be typed.
   */
  | 'either';

/** What a query reads from: `mara`, `mara AS m`, `(lv_tab)`, `@itab AS i`, `+cte`. */
export interface SqlSource {
  /** The table or view, if the statement names one. */
  table: string | undefined;
  /** What stands before the `~` of its columns: the alias, else the table. */
  name: string | undefined;
}

/** A SELECT, or the rows a DELETE FROM is about. */
export interface SqlQuery {
  sources: SqlSource[];
  /** The query it is a subquery of. */
  outer: SqlQuery | undefined;
  /** Whether it selects all columns: `SELECT *`, `FIELDS *`. */
  all: boolean;
}

/** A stretch of a statement, up to the next one. */
export interface SqlPlace {
  from: number;
  names: SqlName;
  /** The query it is in, if any. */
  query: SqlQuery | undefined;
}

/** The operators that combine queries. */
export const SQL_SET_OPS = new Set(['union', 'intersect', 'except']);

// What names are after a word, up to the next of these words.
const CLAUSES = new Map<string, SqlName>([
  ['select', 'column'],
  ['fields', 'column'],
  ['group', 'column'],
  ['order', 'column'],
  ['from', 'table'],
  ['join', 'table'],
  ['where', 'either'],
  ['on', 'either'],
  ['having', 'either'],
  ['set', 'either'],
  ['into', 'abap'],
  ['appending', 'abap'],
  ['for', 'abap'],
  ['up', 'abap'],
  ['offset', 'abap'],
  ['package', 'abap'],
  ['client', 'abap'],
  ['using', 'abap'],
  ['values', 'abap'],
  ['%_hints', 'abap'],
  ['connection', 'other'],
  ['bypassing', 'other'],
  ['indicators', 'other'],
  ...Array.from(SQL_SET_OPS, (word) => [word, 'other'] as const),
]);
// Pairs in which such a word starts no clause.
const NO_CLAUSE = new Set(['insert into', 'corresponding fields', 'for update', 'set structure']);
// What the one name after these words is, whatever it is spelled like: an alias, a pattern.
const NAME_AFTER = new Map<string, SqlName>([
  ['as', 'other'],
  ['like', 'abap'],
]);
// The words before the `*` that stands for all columns; after others it multiplies.
const BEFORE_STAR = new Set(['select', 'single', 'update', 'distinct', 'fields']);
// Words that compare the operand before them, as operators do.
const COMPARISONS = new Set('eq ne lt le gt ge in like between is'.split(' '));

// The first words of ABAP SQL. OPEN also opens datasets, the last three also change internal tables.
const STATEMENTS = new Set(['select', 'with', 'update', 'open', 'insert', 'modify', 'delete']);
// What follows the target of INSERT, MODIFY and DELETE only where it is a database table.
const DATABASE_ONLY = new Set([
  'client',
  'connection',
  'using client',
  'using clients',
  'using all',
  'from table',
]);
// Where DELETE FROM deletes data clusters: `DELETE FROM MEMORY ID 'x'`.
const CLUSTERS = new Set(['memory', 'database', 'shared']);

// Parentheses nested deeper than any code needs are not read: the call stack would overflow.
const MAX_DEPTH = 200;

/** Tokens written without a blank between them: `a~b`, `@ls-c+2(3)`, `MAX( a )`, `=`. */
type Run = [SyntaxNode, ...SyntaxNode[]];

/** Keywords and commas stand for themselves, whatever they are written next to. */
const standsAlone = (token: SyntaxNode): boolean => token.name === ',' || KEYWORD.test(token.name);

/** Whether nothing but the escape of a name (`+!off`) stands between two tokens. */
function isAttached(left: SyntaxNode, right: SyntaxNode, doc: Text): boolean {
  const gap = right.from - left.to;
  return gap === 0 || (gap === 1 && doc.sliceString(left.to, right.from) === '!');
}

function runsOf(tokens: readonly SyntaxNode[], doc: Text): Run[] {
  const runs: Run[] = [];
  for (const token of tokens) {
    const run = runs.at(-1);
    const before = run?.at(-1);
    if (!run || !before || standsAlone(before) || standsAlone(token)) runs.push([token]);
    else if (isAttached(before, token, doc)) run.push(token);
    else runs.push([token]);
  }
  return runs;
}

const isGroup = (node: SyntaxNode): boolean =>
  node.name === 'ParenGroup' || node.name === 'BracketGroup';

/** The tokens inside the parentheses or brackets of `group`, which a token or an error ends. */
function contentOf(group: SyntaxNode): SyntaxNode[] {
  const tokens: SyntaxNode[] = [];
  for (let node = nextOf(group.firstChild!); node?.nextSibling; node = nextOf(node))
    tokens.push(node);
  return tokens;
}

/** Whether `node` ends with parentheses or brackets not closed yet: the text after it is in them. */
function isOpen(node: SyntaxNode): boolean {
  let last = node;
  while (last.lastChild) last = last.lastChild;
  return last.type.isError;
}

/** Whether `group` follows no name, then `(lv_where)` names data that holds a part of the statement. */
const takesDynamic = (group: SyntaxNode): boolean => group.prevSibling?.to !== group.from;

/** Whether `group` holds such a name and not, after a blank, a part of the statement: `( col )`. */
const isDynamic = (group: SyntaxNode): boolean =>
  takesDynamic(group) && contentOf(group)[0]?.from === group.from + 1;

/** Whether one of `tokens`, or one inside them, marks a name of the program with `@`. */
function escapes(tokens: readonly SyntaxNode[], doc: Text): boolean {
  let found = false;
  for (const token of tokens)
    token.cursor().iterate(({ from }) => {
      found ||= doc.sliceString(from, from + 1) === '@';
    });
  return found;
}

/** The sources a name in `query` can refer to, those of the innermost query first. */
export const visibleSources = (query: SqlQuery | undefined): SqlSource[] =>
  query ? [...query.sources, ...visibleSources(query.outer)] : [];

/** What reading a statement and the parentheses in it shares. */
interface Statement {
  doc: Text;
  /** Whether it marks names of the program with `@`: then all others are the database's. */
  escaped: boolean;
  /** Where its own text starts: the text before it belongs to all statements of a chain. */
  from: number;
  /** Its places, those of the statements of the chain before it first. */
  places: SqlPlace[];
}

/** Reads a statement, or what parentheses in it hold, clause by clause and notes its places. */
class SqlReader {
  private readonly statement: Statement;
  private readonly runs: Run[];
  private readonly outer: SqlQuery | undefined;
  private readonly depth: number;
  // What names are in the current clause, and its query.
  private names: SqlName;
  private query: SqlQuery | undefined;

  constructor(
    statement: Statement,
    tokens: readonly SyntaxNode[],
    { names, query }: Omit<SqlPlace, 'from'>,
    depth = 0,
  ) {
    this.statement = statement;
    this.runs = runsOf(tokens, statement.doc);
    this.names = names;
    this.outer = query;
    this.query = query;
    this.depth = depth;
  }

  /** Whether it is ABAP SQL: INSERT, MODIFY and DELETE also change internal tables. */
  isSql(escaped: boolean): boolean {
    const [verb, second, third] = [this.word(0), this.word(1), this.word(2)];
    if (verb === 'open') return second === 'cursor';
    if (second === 'into' || second === 'from') return !CLUSTERS.has(third);
    if (third === 'from' && (escaped || verb === 'insert' || this.isQuery(3))) return true;
    return (
      verb === 'select' ||
      verb === 'with' ||
      verb === 'update' ||
      DATABASE_ONLY.has(third) ||
      DATABASE_ONLY.has(`${third} ${this.text(3)}`)
    );
  }

  read(): void {
    for (let i = 0; i < this.runs.length; i++) {
      if (this.isNamed(i)) this.nameAfter(i++);
      else if (this.names === 'table' && (!CLAUSES.has(this.word(i)) || this.text(i + 1) === 'as'))
        this.source(i);
      else if (this.startsClause(i)) this.clause(i);
      else this.operand(i);
    }
  }

  /** The first token at `i`, lower-cased, '' past the end. */
  private text(i: number): string {
    let token: SyntaxNode | null | undefined = this.runs[i]?.[0];
    while (token?.firstChild) token = token.firstChild;
    return token ? lowerText(token, this.statement.doc) : '';
  }

  /** The keyword at `i`, lower-cased, '' for anything else. */
  private word(i: number): string {
    const text = this.text(i);
    return text === '%_hints' || KEYWORD.test(this.runs[i]?.[0].name ?? '') ? text : '';
  }

  /** Whether `( SELECT ... )` stands at `i`. */
  private isQuery(i: number): boolean {
    const group = this.runs[i]?.[0];
    return (
      group?.name === 'ParenGroup' && isWord(contentOf(group)[0], 'select', this.statement.doc)
    );
  }

  /** Whether one name follows the word at `i`, see NAME_AFTER, and not a query: `+cte AS ( SELECT`. */
  private isNamed(i: number): boolean {
    return NAME_AFTER.has(this.text(i)) && this.text(i + 1) !== '(';
  }

  private nameAfter(i: number): void {
    this.mark(this.runs[i]![0].to, NAME_AFTER.get(this.text(i)));
    const name = this.runs[i + 1];
    if (name) this.resume(name.at(-1)!);
  }

  private startsClause(i: number): boolean {
    const word = this.word(i);
    return (
      CLAUSES.has(word) &&
      !NO_CLAUSE.has(`${this.word(i - 1)} ${word}`) &&
      !NO_CLAUSE.has(`${word} ${this.word(i + 1)}`)
    );
  }

  private clause(i: number): void {
    const word = this.word(i);
    if (word === 'select' || (word === 'from' && this.word(i - 1) === 'delete'))
      this.query = { sources: [], outer: this.outer, all: false };
    this.names = this.namesAfter(word);
    this.mark(this.runs[i]![0].to);
  }

  private namesAfter(word: string): SqlName {
    const names = CLAUSES.get(word)!;
    // Outside queries FROM names what is written to the database: `UPDATE mara FROM wa`.
    if (names === 'table' && !this.query) return 'abap';
    return names === 'either' && this.statement.escaped ? 'column' : names;
  }

  /** The source at `i`, after FROM or JOIN; parentheses may hold more joins. */
  private source(i: number): void {
    const run = this.runs[i]!;
    const [first, ...rest] = run;
    this.names = 'other';
    if (first.name === 'ParenGroup' && !isDynamic(first)) {
      this.inside(first, 'table');
    } else {
      const text = this.text(i);
      // Not `@itab`, `+cte` or `(lv_tab)`.
      const isTable = /^[\w/]/u.test(text);
      // A view may have `( parameters )`, but `view\_assoc` leads to another one.
      const isSource = isTable && rest.every((token) => token.name === 'ParenGroup');
      const table = isSource ? text : undefined;
      const alias = this.text(i + 1) === 'as' ? this.text(i + 2) : '';
      this.query!.sources.push({ table, name: alias || table });
      this.mark(isTable ? first.to : first.from);
      this.operand(i);
    }
    this.resume(run.at(-1)!);
  }

  /** The operand at `i`: `a~b`, `@lv`, `MAX( a )`, `( ... )`, an operator or a keyword. */
  private operand(i: number): void {
    const run = this.runs[i]!;
    const [first] = run;
    if (this.text(i).startsWith('@')) {
      this.mark(first.from, 'abap');
      this.resume(run.at(-1)!);
      return;
    }
    if (this.text(i) === '*' && this.query && BEFORE_STAR.has(this.word(i - 1)))
      this.query.all = true;
    const isColumn = this.names === 'either' && (this.isCompared(i) || this.isQualified(run));
    const names = isColumn ? 'column' : this.names;
    if (isColumn) this.mark(first.from, names);
    for (const token of run) if (isGroup(token)) this.inside(token, names);
    if (isColumn) this.resume(run.at(-1)!);
  }

  /** Whether the operand at `i` is compared or calculated with: `a = 1`, `a NOT IN r`, `a + 1`. */
  private isCompared(i: number): boolean {
    const next = i + (this.word(i + 1) === 'not' ? 2 : 1);
    return this.runs[next]?.[0].name === 'Operator' || COMPARISONS.has(this.word(next));
  }

  /** Whether `run` names a column of a source, `m~matnr`, and not an interface's attribute. */
  private isQualified([first, selector]: Run): boolean {
    if (selector?.name !== 'InterfaceSelector') return false;
    const source = lowerText(first, this.statement.doc);
    return visibleSources(this.query).some(({ name }) => name === source);
  }

  /** Reads what `group` holds, where names are `names`. */
  private inside(group: SyntaxNode, names: SqlName): void {
    const inner = isDynamic(group) ? 'abap' : names;
    this.mark(group.from + 1, takesDynamic(group) ? 'abap' : names);
    this.mark(group.from + 2, inner);
    if (this.depth < MAX_DEPTH) {
      const around = { names: inner, query: this.query };
      new SqlReader(this.statement, contentOf(group), around, this.depth + 1).read();
    }
    this.resume(group, names);
  }

  /** From `from` on, names are `names`. */
  private mark(from: number, names = this.names): void {
    const { places, from: start } = this.statement;
    places.push({ from: Math.max(from, start), names, query: this.query });
  }

  /** After `node`, and a blank, names are `names`. */
  private resume(node: SyntaxNode, names = this.names): void {
    if (!isOpen(node)) this.mark(node.to + 1, names);
  }
}

/** The places of `statement` in the order of the text, none if it is not ABAP SQL. */
export function sqlPlaces(statement: SyntaxNode, doc: Text): SqlPlace[] {
  const places: SqlPlace[] = [];
  const verb = statement.firstChild!;
  if (!KEYWORD.test(verb.name) || !STATEMENTS.has(lowerText(verb, doc))) return places;
  const names = lowerText(verb, doc) === 'open' ? 'abap' : 'other';
  const chain = unchained(statement);
  const escaped = chain.some(({ tokens }) => escapes(tokens, doc));
  // shortcut: reads the text before a colon again for each statement of the chain, which takes 0.3 s
  // for 10,000 statements after 50 columns: read it once if programs have such chains.
  for (const { from, tokens } of chain) {
    const reader = new SqlReader({ doc, escaped: escapes(tokens, doc), from, places }, tokens, {
      names,
      query: undefined,
    });
    const isSql = reader.isSql(escaped);
    places.push({ from, names: isSql ? names : 'abap', query: undefined });
    if (isSql) reader.read();
  }
  return places;
}

// The places of statements per syntax tree, by where the statement starts.
const placesByTree = new WeakMap<Tree, Map<number, SqlPlace[]>>();

/** The place of `pos` in the ABAP SQL statement that `node` is in; undefined in other statements. */
export function sqlPlaceAt(
  tree: Tree,
  node: SyntaxNode,
  pos: number,
  doc: Text,
): SqlPlace | undefined {
  let statement: SyntaxNode | null = node;
  while (statement && !isStatementNode(statement)) statement = statement.parent;
  if (!statement) return undefined;
  const { from } = statement;
  const places = kept(
    kept(placesByTree, tree, () => new Map()),
    from,
    () => sqlPlaces(statement, doc),
  );
  return places.length ? spanAt(places, pos) : undefined;
}

/** Whether the name `node` is a column, table or alias of ABAP SQL and not a name of the program. */
export function isOpenSqlName(tree: Tree, node: SyntaxNode, doc: Text): boolean {
  const names = sqlPlaceAt(tree, node, node.from, doc)?.names;
  return names === 'column' || names === 'table' || names === 'other';
}
