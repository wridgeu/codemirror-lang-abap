import type { InputStream } from '@lezer/lr';

import {
  AT_SIGN,
  BACKQUOTE,
  BACKSLASH,
  DQUOTE,
  LBRACE,
  LPAREN,
  MINUS,
  NEWLINE,
  PERIOD,
  PIPE,
  QUOTE,
  RBRACE,
  RPAREN,
  SLASH,
  STAR,
  STATEMENT_LIMIT,
  TILDE,
  type Chars,
  commentAt,
  fold,
  isSpace,
  isWord,
  lineBreakBefore,
  lineEnd,
} from './chars.ts';

/**
 * Depth-0 items of a statement; `truncated` when it is longer than the look-ahead bound.
 */
export type Items = string[] & { truncated?: boolean };

// A tally follows a single stream as its input position changes.
type StatementInput = Pick<InputStream, 'pos' | 'peek'>;

// SELECT / WITH statements, and the open statement before a line-start CASE / WHEN / ELSE: the
// statement is read once up to its period into depth-0 items (lower-case words and `()` for a
// bracket group), skipping literals, templates and comments.

/**
 * Offset after the string template starting at `offset` (escapes and nested `{ }` aware); its
 * literal text ends at the line end, and an embedded expression at a period, which ends the
 * statement whatever is open (MissingClose in abap.grammar). Templates and embedded expressions
 * nest by turns, so the depth is odd in template text and even in an expression: a loop, as
 * nesting has no bound.
 */
function skipTemplate(input: Chars, offset: number, limit: number) {
  let depth = 1;
  let i = offset + 1;
  while (i < limit) {
    const c = input.peek(i);
    // Past the input end, each open level steps one further (as recursion would).
    if (c === -1) return Math.min(i + depth, limit);
    const text = depth % 2 === 1;
    const change = text ? textDepth(c) : expressionDepth(c, depth);
    if (depth + change === 0) return c === PIPE ? i + 1 : i;
    depth += change;
    i = text ? i + (c === BACKSLASH ? 2 : 1) : skipInExpression(input, c, i, limit);
  }
  return i;
}

/** Template text: `{` opens an expression; `|` ends the text, and so does a line end. */
function textDepth(c: number) {
  if (c === LBRACE) return 1;
  return c === PIPE || c === NEWLINE ? -1 : 0;
}

/**
 * An embedded expression (it goes on across line ends): `|` opens a template, `}` ends it, and a
 * period ends all `depth` levels.
 */
function expressionDepth(c: number, depth: number) {
  if (c === PIPE) return 1;
  if (c === PERIOD) return -depth;
  return c === RBRACE ? -1 : 0;
}

/** Offset after `c` at `offset` in an embedded expression: literals and comments are skipped whole. */
function skipInExpression(input: Chars, c: number, offset: number, limit: number) {
  if (c === QUOTE || c === BACKQUOTE) return skipLiteral(input, offset, limit);
  return commentAt(input, offset) ? lineEnd(input, offset, limit) : offset + 1;
}

/** Offset after the `'` or backquote literal at `offset` (doubled quotes escape). */
function skipLiteral(input: Chars, offset: number, limit: number) {
  const quote = input.peek(offset);
  let i = offset + 1;
  while (i < limit) {
    const c = input.peek(i);
    if (c === -1 || c === NEWLINE) return i;
    i++;
    if (c === quote) {
      if (input.peek(i) !== quote) return i;
      i++;
    }
  }
  return i;
}

/** Takes the depth-0 items of a statement scan, in order. */
type ItemSink = (item: string) => void;

// A scan can resume between items. Restart after a cut inside opaque text. A period or EOF ends it.
type ScanState = 'ready' | 'cut' | 'ended';

interface Scan {
  i: number;
  depth: number;
  /**
   * The bracket depth of the part the scan is in that no item comes from, or 0: a subquery (a
   * SELECT inside brackets) or a host expression `@( )`, ABAP whose `count( )` calls a method.
   */
  query: number;
  state: ScanState;
}

/** Offset after the word (with `-`, `/`, `~`, `@`) at `offset`; hands on its item (itemOf). */
function readItemWord(input: Chars, offset: number, scan: Scan, take: ItemSink): number {
  let word = '';
  let i = offset;
  for (
    let d = input.peek(i);
    isWord(d) || d === MINUS || d === SLASH || d === TILDE || d === AT_SIGN;
    d = input.peek(++i)
  ) {
    if (word.length < 32) word += String.fromCharCode(fold(d));
  }
  if (scan.query === 0) {
    const item = itemOf(input, word, i, scan);
    if (item) take(item);
  }
  return i;
}

/** The item of a word outside a subquery or host expression: the word at depth 0, or null. */
function itemOf(input: Chars, word: string, end: number, scan: Scan) {
  // `@(` opens a host expression: ABAP, no item comes from it.
  if (word === '@' && input.peek(end) === LPAREN) scan.query = scan.depth + 1;
  return scan.depth === 0 ? word : nestedItem(input, word, end, scan);
}

/**
 * What a SELECT list needs from a word inside brackets, at any depth: `(agg)` for an aggregate
 * call (`coalesce( abs( MAX( a ) ), 0 )`) and `(over)` for the OVER of a window function. A
 * subquery starts at its SELECT: nothing in it counts.
 */
function nestedItem(input: Chars, word: string, end: number, scan: Scan) {
  if (word === 'select') scan.query = scan.depth;
  else if (word === 'over') return '(over)';
  else if (AGGREGATES.has(word) && input.peek(end) === LPAREN) return '(agg)';
  return null;
}

/** Depth-0 items of the statement from `offset` to its period or the look-ahead limit. */
export function statementItems(input: Chars, offset: number): Items {
  const items: Items = [];
  const limit = offset + STATEMENT_LIMIT;
  const scan: Scan = { i: offset, depth: 0, query: 0, state: 'ready' };
  scanItems(input, scan, limit, (item) => items.push(item));
  // A statement longer than the look-ahead bound cannot be classified (isSelectLoop says no).
  items.truncated = scan.i >= limit;
  return items;
}

/**
 * Reads the depth-0 items from `scan.i` up to `limit` or the statement's period, handing each to
 * `take`, and leaves `scan` where it stopped. Continuing a scan that is not `cut` reads exactly
 * the items a scan from its start would.
 */
function scanItems(input: Chars, scan: Scan, limit: number, take: ItemSink): void {
  let i = scan.i;
  while (i < limit) {
    const c = input.peek(i);
    if (c === -1 || c === PERIOD) {
      scan.state = 'ended';
      break;
    }
    const next = skipOpaque(input, c, i, limit);
    if (next !== i) {
      i = next;
      if (i >= limit) scan.state = 'cut';
    } else if (isWord(c) || c === AT_SIGN || c === SLASH) {
      i = readItemWord(input, i, scan, take);
    } else {
      scan.depth = bracketDepth(c, scan.depth, take);
      // The bracket that opened the subquery or host expression closes.
      if (scan.depth < scan.query) scan.query = 0;
      i++;
    }
  }
  scan.i = i;
}

/**
 * Offset after the literal, template or comment that `c` (the character at `offset`) opens, or
 * `offset` when it opens none. Takes the character its callers already read: scans call it for
 * every character.
 */
function skipOpaque(input: Chars, c: number, offset: number, limit: number): number {
  if (c === QUOTE || c === BACKQUOTE) return skipLiteral(input, offset, limit);
  if (c === PIPE) return skipTemplate(input, offset, limit);
  if (c !== DQUOTE && c !== STAR) return offset;
  return commentAt(input, offset) ? lineEnd(input, offset, limit) : offset;
}

/** Hands on `()` for a bracket group opening at depth 0; the bracket depth after `c`. */
function bracketDepth(c: number, depth: number, take: ItemSink): number {
  if (c === LPAREN) {
    if (depth === 0) take('()');
    return depth + 1;
  }
  return c === RPAREN ? Math.max(depth - 1, 0) : depth;
}

const AGGREGATES: ReadonlySet<string | undefined> = new Set(
  'avg count max min sum string_agg median stddev var corr corr_spearman grouping'.split(' '),
);
const LIST_END: ReadonlySet<string | undefined> = new Set(
  'where group having order into appending up offset union intersect except for bypassing connection client using privileged with'.split(
    ' ',
  ),
);
const SET_OPERATORS: ReadonlySet<string | undefined> = new Set(['union', 'intersect', 'except']);
const OLD_LIST_END: ReadonlySet<string | undefined> = new Set(['from', 'into', 'appending']);

/**
 * Whether the SELECT list `items[from, to)` holds an aggregate function (not a window function,
 * which OVER follows), also inside functions or CAST, but not in a subquery. Without GROUP BY
 * that makes one result row, also in `SUM( a ) + 1`.
 */
function hasAggregate(items: Items, from: number, to: number) {
  for (let i = from; i < to; i++) {
    const item = items[i];
    if (item === '(agg)' && items[i + 1] !== '(over)') return true;
    if (AGGREGATES.has(item) && items[i + 1] === '()' && items[i + 2] !== 'over') return true;
  }
  return false;
}

/** Whether the target is an internal table without PACKAGE SIZE, and whether GROUP BY is given. */
function selectClauses(items: Items) {
  let tableTarget = false;
  let packageSize = false;
  let groupBy = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === 'into' || item === 'appending') tableTarget ||= intoTable(items, i + 1);
    else if (item === 'package' && items[i + 1] === 'size') packageSize = true;
    else if (item === 'group' && items[i + 1] === 'by') groupBy = true;
  }
  return { tableTarget: tableTarget && !packageSize, groupBy };
}

/** Whether the INTO / APPENDING target from `i` is [CORRESPONDING FIELDS OF] TABLE. */
function intoTable(items: Items, i: number) {
  const j =
    items[i] === 'corresponding' && items[i + 1] === 'fields' && items[i + 2] === 'of' ? i + 3 : i;
  // `INTO table.` / `INTO table WHERE ...` names a scalar target `table`.
  const target = items[j + 1];
  return items[j] === 'table' && target !== undefined && target !== 'from' && !LIST_END.has(target);
}

/**
 * Whether the SELECT whose items follow the `select` word opens a loop (needs ENDSELECT). It does
 * not when SINGLE is given, when the target is an internal table (INTO / APPENDING [CORRESPONDING
 * FIELDS OF] TABLE) without PACKAGE SIZE, or when the list holds an aggregate function and there
 * is no GROUP BY (one result row; a UNION, INTERSECT or EXCEPT of such queries has several).
 * Clauses inside brackets (subqueries) do not count, nor does a statement without FROM (no
 * SELECT statement at all).
 */
export function isSelectLoop(items: Items) {
  if (items.truncated || !items.includes('from') || items[0] === 'single') return false;
  const { tableTarget, groupBy } = selectClauses(items);
  if (tableTarget) return false;
  if (groupBy || items.some((item) => SET_OPERATORS.has(item))) return true;
  const list = selectList(items, items[0] === 'distinct' ? 1 : 0);
  return !list || !hasAggregate(items, list[0], list[1]);
}

/** The select list's item range, old form before FROM / INTO, new form after FIELDS, or null. */
function selectList(items: Items, start: number): [number, number] | null {
  if (items[start] !== 'from') {
    let end = start;
    while (end < items.length && !OLD_LIST_END.has(items[end])) end++;
    return [start, end];
  }
  const from = items.indexOf('fields', start) + 1;
  if (from === 0) return null;
  let end = from;
  while (end < items.length && !LIST_END.has(items[end])) end++;
  return [from, end];
}

/** Whether a WITH statement's main query (after the common table expressions) opens a loop. */
export function isWithLoop(items: Items) {
  const main = items.lastIndexOf('select');
  return main >= 0 && !items.truncated && isSelectLoop(items.slice(main + 1));
}

// CASE / WHEN / ELSE starting a line: in an SQL statement or an open CASE expression they go on
// the statement, elsewhere they start a new one (a missing period before them).
export const SQL_STATEMENTS: ReadonlySet<string | undefined> = new Set([
  'select',
  'with',
  'open',
  'update',
  'modify',
  'insert',
  'delete',
  'merge',
]);
// Words before CASE that make it an addition (IGNORING CASE), not a CASE expression.
export const CASE_ADDITION: ReadonlySet<string | undefined> = new Set([
  'ignoring',
  'respecting',
  'upper',
  'lower',
]);

/** The running count of a statement's items up to `at` (absolute), for line-start CASE words. */
interface Tally {
  /** Absolute offsets: the statement's start, and where its scan stands. */
  start: number;
  at: number;
  depth: number;
  query: number;
  state: ScanState;
  first: string | undefined;
  prev: string | undefined;
  /** CASE expressions without their END. */
  open: number;
}

/**
 * Per parse (an input stream holds one text): statement starts found from line breaks, and the
 * tally of the last statement. Each line-start CASE / WHEN / ELSE of a long statement then scans
 * only the text since the previous one, instead of the whole statement again. Both give exactly
 * what a scan without them gives, so results never depend on which positions were asked before.
 */
interface Memo {
  /** Absolute line break offset: the start of the open statement in the lines before it. */
  starts: Map<number, number>;
  tally: Tally | null;
}

const memos = new WeakMap<StatementInput, Memo>();

function memoOf(input: StatementInput): Memo {
  let memo = memos.get(input);
  if (!memo) memos.set(input, (memo = { starts: new Map(), tally: null }));
  return memo;
}

/**
 * Offset (negative or 0) where the open statement before the input position starts: after the
 * last period outside literals and comments, or the input start.
 */
function openStatementStart(input: StatementInput): number {
  const starts = memoOf(input).starts;
  const base = input.pos;
  let key: number | null = null;
  let end = 0;
  for (;;) {
    const brk = lineBreakBefore(input, end, -base - 1);
    const start = lineStatementStart(input, brk, end) ?? starts.get(base + brk);
    if (start !== undefined) {
      if (key !== null) starts.set(key, start);
      return start - base;
    }
    key ??= base + brk;
    end = brk;
  }
}

/** The statement start (absolute) in the line after `brk` up to `end`, if it holds one. */
function lineStatementStart(input: StatementInput, brk: number, end: number): number | undefined {
  const lineStart = brk + 1;
  const period = input.peek(lineStart) === STAR ? null : lastPeriod(input, lineStart, end);
  if (period !== null) return input.pos + period + 1;
  return input.peek(brk) === -1 ? input.pos + lineStart : undefined;
}

/**
 * Offset of the last period in the code (not literals or a comment) from `from` to `to`, or null.
 * The offsets are negative (before the input position), so -1 cannot mean "none". A line may
 * start inside a template's embedded expression, which goes on across lines: a `}` without its
 * `{` ends it, and template text follows, up to the template's `|`.
 */
function lastPeriod(input: Chars, from: number, to: number): number | null {
  let found = null;
  let i = from;
  while (i < to) {
    const c = input.peek(i);
    const next = c === RBRACE ? skipTemplate(input, i, to) : skipOpaque(input, c, i, to);
    if (next !== i) i = next;
    else if (c === PERIOD) found = i++;
    else i++;
  }
  return found;
}

/** Counts items up to the input position, including a word crossing it. */
function currentTally(input: StatementInput): Tally {
  const memo = memoOf(input);
  const base = input.pos;
  const prior = memo.tally;
  let tally =
    prior && prior.state !== 'cut' && prior.start <= base && prior.at <= base
      ? prior
      : newTally(base + openStatementStart(input));
  for (;;) {
    advance(input, tally);
    // A period before the input position closes the tallied statement: the next one starts after it.
    if (tally.state !== 'ended') break;
    tally = newTally(tally.at + 1);
  }
  memo.tally = tally;
  return tally;
}

/** Scans the tallied statement on from where it stands up to the input position. */
function advance(input: StatementInput, tally: Tally): void {
  const base = input.pos;
  const scan: Scan = {
    i: tally.at - base,
    depth: tally.depth,
    query: tally.query,
    state: 'ready',
  };
  scanItems(input, scan, 0, (item) => count(tally, item));
  tally.at = base + scan.i;
  tally.depth = scan.depth;
  tally.query = scan.query;
  tally.state = scan.state;
}

const newTally = (start: number): Tally => ({
  start,
  at: start,
  depth: 0,
  query: 0,
  state: 'ready',
  first: undefined,
  prev: undefined,
  open: 0,
});

/** Counts `item` into the tally: the first item, and CASE expressions opened and ended. */
function count(tally: Tally, item: string): void {
  if (tally.first === undefined) tally.first = item;
  if (item === 'case' && !CASE_ADDITION.has(tally.prev)) tally.open++;
  else if (item === 'end' && tally.open > 0) tally.open--;
  tally.prev = item;
}

/**
 * Where an incremental parse may reuse nodes again after a change that ends at `from` (absolute
 * offsets in `text`, up to `to`): after the last period of the first line after the change's that
 * holds one. A token after it looks behind at most to the start of the line of the last period
 * before it (the statement scan above stops there; the other look behinds end at the previous
 * code character), so it reads only text the change left alone. Brackets the change left open do
 * not reach past that period either: it ends them (MissingClose in abap.grammar). The scan starts
 * at the statement the change is in, to know the literals and comments it passes.
 */
export function reuseStart(text: Chars, from: number, to: number): number {
  // Skip the line the change ends in, even when it ends at the line start: the change may have
  // turned a `*` comment line into code, which the old tokens behind it did not look past.
  const next = lineEnd(text, from, to) + 1;
  let found = -1;
  for (let i = reuseEnd(text, from); i < to;) {
    const c = text.peek(i);
    if (c === NEWLINE && found >= 0) return found + 1;
    const skipped = skipOpaque(text, c, i, to);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    if (c === PERIOD && i >= next) found = i;
    i++;
  }
  return found >= 0 ? found + 1 : to;
}

/**
 * Where an incremental parse must stop reusing nodes before a change that starts at `to`: after
 * the last period before it, so the statement the change is in parses anew. Its tokens look ahead
 * across the change (a block word reads the words after it, SELECT its whole statement), and
 * Lezer records that on the nodes before them only when no comment lies between: a node reduced
 * at a token behind a comment keeps the look-ahead the parse had before that token (Stack.storeNode
 * moves the look-ahead record behind the node with the comment). Reused nodes lose theirs too
 * (Stack.useNode does not raise the parse's look-ahead to theirs).
 */
export function reuseEnd(text: Chars, to: number): number {
  let end = to;
  for (;;) {
    let line = end;
    while (line > 0 && text.peek(line - 1) !== NEWLINE) line--;
    const period = text.peek(line) === STAR ? null : lastPeriod(text, line, end);
    if (period !== null) return period + 1;
    if (line === 0) return 0;
    end = line - 1;
  }
}

// The last statementWord answer per parse, and the (absolute) code offset it was asked at.
const words = new WeakMap<StatementInput, { at: number; word: string }>();

/**
 * The open statement's first word, lower case, up to a hyphen (`selection` for SELECTION-SCREEN),
 * or ''. Asked again later on the same line, it reads only the text since: a long line of keywords
 * would otherwise be read from its start for each.
 */
export function statementWord(input: StatementInput): string {
  const last = words.get(input);
  const base = input.pos;
  if (last && last.at <= base && sameStatementLine(input, last.at - base)) {
    last.at = base;
    return last.word;
  }
  const word = firstWord(input, openStatementStart(input));
  words.set(input, { at: base, word });
  return word;
}

/** Whether the code from `from` (relative) to the input position holds no line break or period. */
function sameStatementLine(input: Chars, from: number) {
  for (let i = from; i < 0;) {
    const c = input.peek(i);
    if (c === NEWLINE || c === PERIOD) return false;
    const next = c === RBRACE ? skipTemplate(input, i, 0) : skipOpaque(input, c, i, 0);
    i = next === i ? i + 1 : next;
  }
  return true;
}

/** The word at `start` (relative) after blanks and comments, up to a hyphen, or ''. */
function firstWord(input: Chars, start: number) {
  let i = start;
  for (;;) {
    if (i >= 0) return '';
    if (isSpace(input.peek(i))) i++;
    else if (commentAt(input, i)) i = lineEnd(input, i, 0);
    else break;
  }
  let word = '';
  for (let c = input.peek(i); i < 0 && isWord(c); c = input.peek(++i)) {
    word += String.fromCharCode(fold(c));
  }
  return word;
}

export function inSqlCase(input: StatementInput): boolean {
  const tally = currentTally(input);
  return SQL_STATEMENTS.has(tally.first) || tally.open > 0;
}
