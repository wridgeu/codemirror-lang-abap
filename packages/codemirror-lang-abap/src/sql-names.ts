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

/** A SELECT, or the rows a DELETE FROM or UPDATE is about. */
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
  // `CLIENT SPECIFIED mandt`, `CREATING READER FOR COLUMNS col`.
  ['specified', 'column'],
  ['columns', 'column'],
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
// Words that start a JOIN clause after a table source.
const JOIN_STARTS = new Set(['inner', 'left', 'right', 'cross', 'outer', 'join']);

// Words between JOIN and the table: `WITH ASSOCIATIONS ( JOIN TO ONE tab AS _b ON ... )`.
const CARDINALITY = new Set(['to', 'one', 'many']);
// What the one name after these words is, whatever it is spelled like: an alias, a pattern.
const NAME_AFTER = new Map<string, SqlName>([
  ['as', 'other'],
  ['like', 'abap'],
]);
// The words before the `*` that stands for all columns; after others it multiplies.
const BEFORE_STAR = new Set(['select', 'single', 'update', 'distinct', 'fields']);
// Words that compare the operand before them, as operators do.
const COMPARISONS = new Set('eq ne lt le gt ge in like between is'.split(' '));

// The first words of ABAP SQL. OPEN also opens datasets, which has only names of the program.
const STATEMENTS = new Set(['select', 'with', 'update', 'open', 'insert', 'modify', 'delete']);
// Those that also change internal tables.
const CHANGES = new Set(['insert', 'modify', 'delete']);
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

/** Whether `right` goes on the operand `left` is in. */
const isAttached = (left: SyntaxNode, right: SyntaxNode, doc: Text): boolean =>
  !standsAlone(left) &&
  !standsAlone(right) &&
  // The escape of a name may stand between them: `lv+!off`.
  ['', '!'].includes(doc.sliceString(left.to, right.from));

function runsOf(tokens: readonly SyntaxNode[], doc: Text): Run[] {
  const runs: Run[] = [];
  for (const token of tokens) {
    const run = runs.at(-1);
    if (run && isAttached(run.at(-1)!, token, doc)) run.push(token);
    else runs.push([token]);
  }
  return runs;
}

/** The tokens inside the parentheses of `group`: a token or an error ends it. */
function contentOf(group: SyntaxNode): SyntaxNode[] {
  const tokens: SyntaxNode[] = [];
  for (let node = nextOf(group.firstChild!)!; node.nextSibling; node = nextOf(node)!)
    tokens.push(node);
  return tokens;
}

/** Whether `group` follows no name, then `(lv_where)` names data that holds a part of the statement. */
const takesDynamic = (group: SyntaxNode): boolean => group.prevSibling!.to !== group.from;

/** Whether `group` holds such a name and not, after a blank, a part of the statement: `( col )`. */
const isDynamic = (group: SyntaxNode): boolean =>
  takesDynamic(group) && contentOf(group)[0]?.from === group.from + 1;

/** Whether one of `tokens`, or one inside them, marks a name of the program with `@`. */
function escapes(tokens: readonly SyntaxNode[], doc: Text): boolean {
  for (const token of tokens) {
    let found = false;
    token.cursor().iterate(({ from }) => {
      if (doc.sliceString(from, from + 1) === '@') {
        found = true;
        return false;
      }
      return true;
    });
    if (found) return true;
  }
  return false;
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
  /** The query opened by a leading UPDATE verb, where FROM names program data instead of a table. */
  private updateQuery: SqlQuery | undefined;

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
    if (second === 'into' || second === 'from') return !CLUSTERS.has(third);
    if (third === 'from' && (escaped || verb === 'insert' || this.isQuery(3))) return true;
    return (
      !CHANGES.has(verb) ||
      DATABASE_ONLY.has(third) ||
      DATABASE_ONLY.has(`${third} ${this.text(3)}`)
    );
  }

  read(): void {
    for (let i = 0; i < this.runs.length; i++) {
      if (this.isNamed(i)) this.nameAfter(i++);
      else if (this.startsClause(i)) this.clause(i);
      else if (this.names === 'table' && !CARDINALITY.has(this.word(i))) this.source(i);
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
    if (name) this.mark(name.at(-1)!.to);
  }

  /** The clause keyword at `i`, also where an incomplete FROM/JOIN left it tokenized as a name. */
  private clauseWord(i: number): string {
    const word = this.word(i);
    if (this.names !== 'table' || this.runs[i]?.length !== 1) return word;
    const first = this.runs[i]![0];
    if (!word && this.statement.doc.sliceString(first.from - 1, first.from) === '!') return '';
    // A real table named like a clause (`FROM fields INTO ...`, `FROM connection INNER JOIN ...`)
    // is followed by a clause/join keyword, `AS`, or end of statement, not by a clause body.
    const next = this.runs[i + 1];
    const nextText = this.text(i + 1);
    if (!next || nextText === 'as' || CLAUSES.has(this.word(i + 1)) || JOIN_STARTS.has(nextText))
      return '';
    const text = word || this.text(i);
    if ((text === 'group' || text === 'order') && nextText !== 'by') return '';
    return text;
  }

  private startsClause(i: number): boolean {
    if (i === 0 && this.depth === 0 && this.word(0) === 'update') return true;
    const word = this.clauseWord(i);
    return (
      CLAUSES.has(word) &&
      !NO_CLAUSE.has(`${this.word(i - 1)} ${word}`) &&
      !NO_CLAUSE.has(`${word} ${this.word(i + 1)}`)
    );
  }

  private clause(i: number): void {
    const isUpdate = i === 0 && this.depth === 0 && this.word(0) === 'update';
    const word = isUpdate ? 'update' : this.clauseWord(i);
    // The clause word after DELETE is FROM; UPDATE always targets a database table.
    if (word === 'select' || isUpdate || this.word(i - 1) === 'delete') {
      this.query = { sources: [], outer: this.outer, all: false };
      if (isUpdate) this.updateQuery = this.query;
    }
    this.names = isUpdate ? 'table' : this.namesAfter(word);
    this.mark(this.runs[i]![0].to);
  }

  private namesAfter(word: string): SqlName {
    // Outside queries (and in UPDATE ... FROM wa) FROM names what is written to the database.
    if (word === 'from' && (!this.query || this.query === this.updateQuery)) return 'abap';
    const names = CLAUSES.get(word)!;
    return names === 'either' && this.statement.escaped ? 'column' : names;
  }

  /** The source at `i`, after FROM or JOIN; parentheses may hold more joins. */
  private source(i: number): void {
    const [first, ...rest] = this.runs[i]!;
    this.names = 'other';
    if (first.name === 'ParenGroup' && !isDynamic(first)) {
      this.inside(first, 'table');
      return;
    }
    const text = this.text(i);
    // Not `@itab`, `+cte` or `(lv_tab)`.
    const isTable = /^[\w/]/u.test(text);
    // A view may have `( parameters )`, but `view\_assoc` leads to another one.
    const isSource = isTable && rest.every((token) => token.name === 'ParenGroup');
    const table = isSource ? text : undefined;
    const alias = this.text(i + 1) === 'as' ? this.text(i + 2) : '';
    // `WITH ASSOCIATIONS ( JOIN tab ... )` joins outside a query.
    this.query?.sources.push({ table, name: alias || table });
    this.operand(i, isTable ? first.to : first.from);
  }

  /** The operand at `i`: `a~b`, `@lv`, `MAX( a )`, `( ... )`, an operator or a keyword. */
  private operand(i: number, from = this.runs[i]![0].from): void {
    if (this.text(i) === '*' && this.query && BEFORE_STAR.has(this.word(i - 1)))
      this.query.all = true;
    const run = this.runs[i]!;
    const names = this.namesOf(i, run);
    this.mark(from, names);
    for (const token of run) if (token.name === 'ParenGroup') this.inside(token, names);
  }

  /** What the names of the operand at `i` are. */
  private namesOf(i: number, run: Run): SqlName {
    if (this.text(i).startsWith('@')) return 'abap';
    const isColumn = this.names === 'either' && (this.isCompared(i) || this.isQualified(run));
    return isColumn ? 'column' : this.names;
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
    // Then the clause goes on, but at its very end the cursor may be in one not closed yet.
    this.mark(group.to + 1);
  }

  /** From `from` on, names are `names`. */
  private mark(from: number, names = this.names): void {
    const { places } = this.statement;
    const start = Math.max(from, this.statement.from);
    while (places.at(-1)!.from > start) places.pop();
    places.push({ from: start, names, query: this.query });
  }
}

/** The places of `statement` in the order of the text, none if it is not ABAP SQL. */
export function sqlPlaces(statement: SyntaxNode, doc: Text): SqlPlace[] {
  const places: SqlPlace[] = [];
  const verb = statement.firstChild!;
  if (!KEYWORD.test(verb.name) || !STATEMENTS.has(lowerText(verb, doc))) return places;
  const names = lowerText(verb, doc) === 'open' ? 'abap' : 'other';
  const chain = unchained(statement);
  const branchEscaped = chain.map(({ tokens }) => escapes(tokens, doc));
  const escaped = branchEscaped.some(Boolean);
  // shortcut: reads the text before a colon again for each statement of the chain, which takes 0.3 s
  // for 10,000 statements after 50 columns: read it once if programs have such chains.
  for (let i = 0; i < chain.length; i++) {
    const { from, tokens } = chain[i]!;
    const reader = new SqlReader({ doc, escaped: branchEscaped[i]!, from, places }, tokens, {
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
