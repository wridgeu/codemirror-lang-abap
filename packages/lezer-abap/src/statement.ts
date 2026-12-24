import type { InputStream } from '@lezer/lr';

import {
  AMPERSAND,
  AT_SIGN,
  BACKQUOTE,
  BACKSLASH,
  BANG,
  COLON,
  COMMA,
  EQUALS,
  GT,
  HASH,
  HEADER_LIMIT,
  LBRACE,
  LBRACKET,
  LPAREN,
  LT,
  MINUS,
  NEWLINE,
  PERIOD,
  PIPE,
  PLUS,
  QUOTE,
  RBRACE,
  RBRACKET,
  RPAREN,
  SLASH,
  STAR,
  STATEMENT_LIMIT,
  TILDE,
  type Chars,
  commentAt,
  fold,
  isLineSpace,
  isQuote,
  isWord,
  lineBreakBefore,
  lineEnd,
  operandEndsAt,
  pragmaEnd,
  skipBlank,
} from './chars.ts';

/**
 * Depth-0 items of a statement; `truncated` when it is longer than the look-ahead bound.
 */
type Items = string[] & { truncated?: boolean };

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
  return goOnInTemplate(input, { i: offset + 1, depth: 1 }, limit) ?? limit;
}

/** Where a template read stands: at `i`, `depth` levels deep (odd in text, even in an expression). */
interface TemplateRead {
  i: number;
  depth: number;
}

/**
 * Reads the template on from `read` (skipTemplate): its end offset, or null when `limit` stops
 * the read inside it, `read` then standing before the escape, literal, comment or pragma the
 * limit cuts.
 * Going on from there reads what one read up to the new limit reads.
 */
function goOnInTemplate(input: Chars, read: TemplateRead, limit: number): number | null {
  while (read.i < limit) {
    const { i, depth } = read;
    const c = input.peek(i);
    // Past the input end, each open level steps one further (as recursion would).
    if (c === -1) return Math.min(i + depth, limit);
    const text = depth % 2 === 1;
    const change = text ? textDepth(c) : expressionDepth(c, depth);
    if (depth + change === 0) return c === PIPE ? i + 1 : i;
    const next = templateStep(input, read, c, limit);
    if (next === null) return null;
    read.depth += change;
    read.i = next;
  }
  return null;
}

/**
 * Offset after `c` where `read` stands, an escape in template text, or a literal, comment or
 * pragma in an embedded expression; null when that reaches `limit`.
 */
function templateStep(input: Chars, read: TemplateRead, c: number, limit: number) {
  const i = read.i;
  const skipped =
    read.depth % 2 === 1
      ? i + (c === BACKSLASH && input.peek(i + 1) !== NEWLINE && input.peek(i + 1) !== -1 ? 2 : 0)
      : skipCode(input, c, i, limit);
  if (skipped === i) return i + 1;
  return skipped < limit ? skipped : null;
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

/**
 * Offset after the literal, comment or pragma that `c` (the character at `offset`) starts in code
 * or an embedded expression, or `offset` when it starts none: their `|`, `{ }` and periods are text.
 */
function skipCode(input: Chars, c: number, offset: number, limit: number) {
  if (c === QUOTE || c === BACKQUOTE) return skipLiteral(input, offset, limit);
  if (c === HASH) return pragmaEnd(input, offset, limit);
  return commentAt(input, offset) ? lineEnd(input, offset, limit) : offset;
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
  /** Where the scan stops: the look-ahead bound, or the input position for a tally. */
  limit: number;
  depth: number;
  /**
   * The bracket depth of the part the scan is in that no item comes from, or 0: a subquery (a
   * SELECT inside brackets) or a host expression `@( )`, ABAP whose `count( )` calls a method.
   */
  query: number;
  state: ScanState;
}

const ITEM_SYMBOLS = new Set([MINUS, SLASH, TILDE, AT_SIGN, LT, GT, PLUS]);
const isItemChar = (c: number) => isWord(c) || ITEM_SYMBOLS.has(c);

function isQualifiedWord(input: Chars, start: number): boolean {
  const prev = input.peek(start - 1);
  if (prev === BANG || prev === GT || prev === TILDE) return true;
  return (prev === MINUS || prev === PLUS) && operandEndsAt(input, start - 2);
}

/**
 * Offset after the word (with `-`, `/`, `~`, `@`, `<`, `>`) at `offset`; hands on its item
 * (itemOf). A word crossing the scan's limit counts whole, as far as its item reads (32
 * characters): one longer is cut there, and a cut scan does not go on.
 */
function readItemWord(input: Chars, offset: number, scan: Scan, take: ItemSink): number {
  const end = Math.max(scan.limit, offset + 32);
  let word = '';
  let i = offset;
  for (let d = input.peek(i); isItemChar(d); d = input.peek(++i)) {
    if (i >= end) {
      scan.state = 'cut';
      break;
    }
    if (word.length < 32) word += String.fromCharCode(fold(d));
  }
  if (scan.query === 0) {
    // `@(` opens a host expression: ABAP, no item comes from it.
    if (word === '@' && input.peek(i) === LPAREN) scan.query = scan.depth + 1;
    const item = itemOf(
      word,
      AGGREGATES.has(word) && input.peek(i) === LPAREN,
      scan,
      isQualifiedWord(input, offset),
    );
    if (item) take(item);
  }
  return i;
}

/**
 * The item of a word outside a subquery or host expression: the word at depth 0, what nestedItem
 * makes of it deeper, or null.
 */
function itemOf(word: string, isAgg: boolean, scan: Scan, qualified: boolean) {
  if (qualified) return scan.depth === 0 ? '!' : null;
  if (scan.depth > 0) return nestedItem(word, isAgg, scan);
  return isAgg ? '(agg)' : word;
}

/**
 * What a SELECT list needs from a word inside brackets, at any depth: `(agg)` for an aggregate
 * call (`coalesce( abs( MAX( a ) ), 0 )`) and `(over)` for the OVER of a window function. A
 * subquery starts at its SELECT: nothing in it counts.
 */
function nestedItem(word: string, isAgg: boolean, scan: Scan) {
  if (word === 'select') scan.query = scan.depth;
  else if (word === 'over') return '(over)';
  else if (isAgg) return '(agg)';
  return null;
}

/** Depth-0 items of the statement from `offset` to its period or the look-ahead limit. */
export function statementItems(input: Chars, offset: number): Items {
  const items: Items = [];
  const limit = offset + STATEMENT_LIMIT;
  const scan: Scan = { i: offset, limit, depth: 0, query: 0, state: 'ready' };
  scanItems(input, scan, (item) => item !== ':' && items.push(item));
  // A statement longer than the look-ahead bound cannot be classified (isSelectLoop says no).
  items.truncated = scan.i >= limit;
  return items;
}

const isItemStart = (input: Chars, c: number, i: number) =>
  isWord(c) || c === AT_SIGN || c === SLASH || (c === PLUS && isWord(input.peek(i + 1)));

function stepSymbol(c: number, scan: Scan, take: ItemSink): void {
  if (c === LBRACKET && scan.query === 0) scan.query = scan.depth + 1;
  scan.depth = bracketDepth(c, scan.depth, take);
  // The bracket that opened the subquery or host expression closes.
  if (scan.depth < scan.query) scan.query = 0;
}

/**
 * Reads the depth-0 items from `scan.i` up to its limit or the statement's period, handing each to
 * `take`, and leaves `scan` where it stopped. Continuing a scan that is not `cut` reads exactly
 * the items a scan from its start would.
 */
function scanItems(input: Chars, scan: Scan, take: ItemSink): void {
  const limit = scan.limit;
  let i = scan.i;
  while (i < limit) {
    const c = input.peek(i);
    if (c === -1 || c === PERIOD) {
      scan.state = 'ended';
      break;
    }
    const next = skipOpaque(input, c, i, limit);
    if (next !== i) {
      if (scan.depth === 0 && isQuote(c)) take("'");
      i = next;
      if (i >= limit) scan.state = 'cut';
    } else if (isItemStart(input, c, i)) {
      i = readItemWord(input, i, scan, take);
    } else {
      stepSymbol(c, scan, take);
      i++;
    }
  }
  scan.i = i;
}

/**
 * Offset after the literal, template, comment or pragma that `c` (the character at `offset`)
 * opens, or `offset` when it opens none. Takes the character its callers already read: scans
 * call it for every character.
 */
function skipOpaque(input: Chars, c: number, offset: number, limit: number): number {
  return c === PIPE ? skipTemplate(input, offset, limit) : skipCode(input, c, offset, limit);
}

const DEPTH_ZERO_ITEMS: ReadonlyMap<number, string> = new Map([
  [COLON, ':'],
  [COMMA, ','],
  [STAR, '*'],
  [EQUALS, '='],
  [LT, '<'],
  [GT, '>'],
  [PLUS, '+'],
  [MINUS, '-'],
  [AMPERSAND, '&'],
]);

/**
 * Hands on `()` for a parenthesised group opening at depth 0, and `:` / `,` / `*` for depth-0
 * structural markers; returns the bracket depth after `c`.
 */
function bracketDepth(c: number, depth: number, take: ItemSink): number {
  const marker = depth === 0 ? DEPTH_ZERO_ITEMS.get(c) : undefined;
  if (marker !== undefined) take(marker);
  if (c === LPAREN || c === LBRACKET) {
    if (c === LPAREN && depth === 0) take('()');
    return depth + 1;
  }
  return c === RPAREN || c === RBRACKET ? Math.max(depth - 1, 0) : depth;
}

const AGGREGATES: ReadonlySet<string | undefined> = new Set(
  'avg count max min sum string_agg product median stddev var corr corr_spearman grouping'.split(
    ' ',
  ),
);
const LIST_END: ReadonlySet<string | undefined> = new Set(
  'where group having order into appending up offset union intersect except for bypassing connection client using privileged with'.split(
    ' ',
  ),
);
/** Set operators that combine SELECT results. */
export const SET_OPERATORS: ReadonlySet<string | undefined> = new Set([
  'union',
  'intersect',
  'except',
]);
const OLD_LIST_END: ReadonlySet<string | undefined> = new Set(['from', 'into', 'appending']);

/**
 * Whether the SELECT list `items[from, to)` holds an aggregate function (not a window function,
 * which OVER follows), also inside functions or CAST, but not in a subquery. Without GROUP BY
 * that makes one result row, also in `SUM( a ) + 1`.
 */
function hasAggregate(items: Items, from: number, to: number) {
  for (let i = from; i < to; i++) {
    if (items[i] !== '(agg)') continue;
    if (items[i + 1] === '(over)') continue;
    if (items[i + 1] === '()' && items[i + 2] === 'over') continue;
    return true;
  }
  return false;
}

const pairAt = (items: Items, i: number, first: string, second: string) =>
  items[i] === first && items[i + 1] === second;

const inRange = (range: [number, number] | null, i: number) =>
  range !== null && i >= range[0] && i < range[1];

/** Whether the target is an internal table without PACKAGE SIZE, and whether GROUP BY is given. */
function selectClauses(items: Items, list: [number, number] | null) {
  let tableTarget = false;
  let packageSize = false;
  let groupBy = false;
  for (let i = 0; i < items.length; i++) {
    if (inRange(list, i)) continue;
    const item = items[i];
    if (item === 'into' || item === 'appending') tableTarget ||= intoTable(items, i + 1);
    else if (tableTarget && pairAt(items, i, 'package', 'size')) packageSize = true;
    else if (pairAt(items, i, 'group', 'by')) groupBy = true;
  }
  return { tableTarget: tableTarget && !packageSize, packageSize, groupBy };
}

/** Whether the INTO / APPENDING target from `i` is [CORRESPONDING FIELDS OF] TABLE. */
function intoTable(items: Items, i: number) {
  const j =
    items[i] === 'corresponding' && items[i + 1] === 'fields' && items[i + 2] === 'of' ? i + 3 : i;
  if (items[j] !== 'table') return false;
  if (items[i - 1] === 'appending') return true;
  const target = j + 1;
  if (target >= items.length) return false;
  if (!startsClause(items, target) || pairAt(items, target + 1, 'package', 'size')) return true;
  // In INTO TABLE where WHERE id = 1, the second WHERE starts the clause.
  // In INTO table WHERE where = 1, the second "where" is a column.
  if (!startsClause(items, target + 1)) return false;
  const operand = items[target + 2];
  if (EXPR_OPS.has(operand)) return false;
  // An operator word itself can be a column, as in WHERE eq = 1.
  return !PRED_WORDS.has(operand) || CONDITION_OPERATORS.has(items[target + 3]);
}

// Clause words that need a second word to start their clause.
const CLAUSE_SECOND: ReadonlyMap<string | undefined, string> = new Map([
  ['order', 'by'],
  ['group', 'by'],
  ['up', 'to'],
  ['for', 'all'],
]);

/** Whether `items[k]` starts a clause (`WHERE a`, `ORDER BY`), not names a target (`order.`). */
function startsClause(items: Items, k: number) {
  const word = items[k];
  const next = items[k + 1];
  if ((word !== 'from' && !LIST_END.has(word)) || next === undefined) return false;
  const second = CLAUSE_SECOND.get(word);
  return second === undefined || next === second;
}

/** Whether a set operator at `k` joins another query: UNION [ALL | DISTINCT] SELECT / ( ... ). */
function setOperation(items: Items, k: number) {
  if (!SET_OPERATORS.has(items[k])) return false;
  const next = items[k + 1] === 'all' || items[k + 1] === 'distinct' ? items[k + 2] : items[k + 1];
  return next === 'select' || next === '()';
}

function hasSetOperation(items: Items, list: [number, number] | null): boolean {
  for (let k = 0; k < items.length; k++) {
    if (inRange(list, k)) continue;
    if (setOperation(items, k)) return true;
  }
  return false;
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
  const list = selectList(items, items[0] === 'distinct' ? 1 : 0);
  const { tableTarget, packageSize, groupBy } = selectClauses(items, list);
  if (tableTarget) return false;
  if (packageSize || groupBy || hasSetOperation(items, list)) return true;
  return !list || !hasAggregate(items, list[0], list[1]);
}

const SOURCE_INTRO: ReadonlySet<string | undefined> = new Set(['from', 'join', 'as']);
const FIELDS_STOP: ReadonlySet<string | undefined> = new Set(
  'where into appending group having order up offset union intersect except for'.split(' '),
);
const EXPR_OPS: ReadonlySet<string | undefined> = new Set(['=', '<', '>', '+', '-', '*', '/', '&']);
const PRED_WORDS: ReadonlySet<string | undefined> = new Set(
  'eq ne lt le gt ge is in like between escape'.split(' '),
);
const UNARY_NOT_PREV: ReadonlySet<string | undefined> = new Set([
  'on',
  'and',
  'or',
  'is',
  'not',
  'when',
]);
const CONDITION_OPERATORS: ReadonlySet<string | undefined> = new Set([
  ...EXPR_OPS,
  ...PRED_WORDS,
  'and',
  'or',
]);

const ARITH_OPS: ReadonlySet<string | undefined> = new Set(['+', '-', '*', '/', '&']);
const CASE_ATOM_DENY: ReadonlySet<string | undefined> = new Set(['=', '<', '>', '*', '/', '&']);
const CASE_CONT_OPS: ReadonlySet<string | undefined> = new Set([
  ...CONDITION_OPERATORS,
  'when',
  'then',
  'else',
]);

function readCaseAtom(items: Items, start: number): number {
  let j = start;
  while (items[j] === '+' || items[j] === '-') j++;
  if (j >= items.length || CASE_ATOM_DENY.has(items[j])) return -1;
  j++;
  for (;;) {
    if (items[j] === '!' || items[j] === '()') j++;
    else if (items[j] === '=' && items[j + 1] === '>') j += 2;
    else break;
  }
  return j;
}

function readCaseExpr(items: Items, start: number): number {
  let j = readCaseAtom(items, start);
  if (j < 0) return -1;
  while (j < items.length && ARITH_OPS.has(items[j])) {
    if (items[j] === '&' && items[j + 1] === '&') j++;
    j = readCaseAtom(items, j + 1);
    if (j < 0) return -1;
  }
  return j;
}

function isSqlCaseStart(items: Items, i: number): boolean {
  if (items[i + 1] === 'when') {
    const thenIdx = items.indexOf('then', i + 2);
    return thenIdx !== -1 && items.includes('end', thenIdx + 1);
  }
  const whenIdx = readCaseExpr(items, i + 1);
  if (whenIdx < 0 || items[whenIdx] !== 'when') return false;
  const thenIdx = readCaseExpr(items, whenIdx + 1);
  return thenIdx >= 0 && items[thenIdx] === 'then' && items.includes('end', thenIdx + 1);
}

function isFieldsStop(items: Items, i: number): boolean {
  const word = items[i];
  if (!FIELDS_STOP.has(word)) return false;
  const second = CLAUSE_SECOND.get(word);
  return second === undefined || items[i + 1] === second;
}

/**
 * State machine for `findFieldsStart`: skips `FROM`/`JOIN` sources, `ON` predicates, and nested
 * SQL `CASE ... END` expressions so a column or alias named `fields` is not mistaken for `FIELDS`.
 */
interface FieldsScan {
  /** Whether we are scanning a table/join source list or an `ON` join predicate. */
  mode: 'source' | 'on';
  /** Nesting depth of SQL `CASE ... END` expressions inside the current `ON` predicate. */
  caseDepth: number;
  /** True right after an operator or `ON`/`CASE`/`WHEN`/`THEN`/`ELSE` that expects an operand next. */
  expectOperand: boolean;
}

function stepOnOperand(items: Items, i: number, state: FieldsScan): void {
  const word = items[i];
  if (EXPR_OPS.has(word)) return;
  if (word === 'not' && UNARY_NOT_PREV.has(items[i - 1])) return;
  if (word === 'case' && isSqlCaseStart(items, i)) {
    state.caseDepth++;
    return;
  }
  state.expectOperand = false;
}

function stepCaseItem(items: Items, i: number, state: FieldsScan): void {
  const word = items[i];
  if (state.expectOperand) {
    if (word === 'when' && items[i - 1] === 'case') return;
    stepOnOperand(items, i, state);
  } else if (word === 'end') {
    state.caseDepth--;
  } else if (CASE_CONT_OPS.has(word)) {
    state.expectOperand = true;
  }
}

function stepOnItem(items: Items, i: number, state: FieldsScan): number | 'fields' | 'stop' {
  if (state.caseDepth > 0) {
    stepCaseItem(items, i, state);
    return i;
  }
  const word = items[i];
  if (state.expectOperand) {
    stepOnOperand(items, i, state);
    return i;
  }
  if (CONDITION_OPERATORS.has(word)) {
    state.expectOperand = true;
    return i;
  }
  if (word === 'join') {
    state.mode = 'source';
    return i + 1;
  }
  if (word === 'fields') return 'fields';
  return isFieldsStop(items, i) ? 'stop' : i;
}

function findFieldsStart(items: Items, start: number): number {
  const state: FieldsScan = { mode: 'source', caseDepth: 0, expectOperand: false };
  for (let i = start; i < items.length; i++) {
    if (state.mode === 'source') {
      const word = items[i];
      if (SOURCE_INTRO.has(word)) i++;
      else if (word === 'on') {
        state.mode = 'on';
        state.expectOperand = true;
      } else if (word === 'fields') return i + 1;
      else if (isFieldsStop(items, i)) return 0;
    } else {
      const res = stepOnItem(items, i, state);
      if (res === 'fields') return i + 1;
      if (res === 'stop') return 0;
      i = res;
    }
  }
  return 0;
}

function scanListEnd(items: Items, start: number, stops: ReadonlySet<string | undefined>): number {
  let end = start;
  while (end < items.length) {
    if (
      items[end] === 'as' &&
      end > start &&
      items[end - 1] !== ',' &&
      !EXPR_OPS.has(items[end - 1])
    ) {
      end += 2;
      continue;
    }
    if (stops.has(items[end])) break;
    end++;
  }
  return Math.min(end, items.length);
}

/** The select list's item range, old form before FROM / INTO, new form after FIELDS, or null. */
function selectList(items: Items, start: number): [number, number] | null {
  if (items[start] !== 'from') return [start, scanListEnd(items, start, OLD_LIST_END)];
  const from = findFieldsStart(items, start);
  return from === 0 ? null : [from, scanListEnd(items, from, LIST_END)];
}

/** Whether a WITH statement's main query (after the common table expressions) opens a loop. */
export function isWithLoop(items: Items) {
  if (items.truncated) return false;
  const main = items.findIndex((item, i) => {
    const after = items[i + 1] === '()' ? i + 2 : i + 1;
    return item === 'select' && !(items[after] === 'as' && items[after + 1] === '()');
  });
  return main >= 0 && isSelectLoop(items.slice(main + 1));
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
  /** Absolute offset where the scan stands, from the statement's start on. */
  at: number;
  depth: number;
  query: number;
  state: ScanState;
  first: string | undefined;
  prev: string | undefined;
  /** The word before the chain's colon, or undefined. */
  chain: string | undefined;
  /** CASE expressions without their END. */
  open: number;
}

/**
 * Per parse (an input stream holds one text): statement starts found from line breaks, the read of
 * the line asked last, the first word of the statement asked last, and the tally of the last
 * statement. Each line-start CASE / WHEN / ELSE of a long statement then scans only the text since
 * the previous one, and each keyword of a long line only the text since the one before, instead of
 * the whole statement or line again. They give exactly what a scan without them gives, so results
 * never depend on which positions were asked before.
 */
interface Memo {
  /** Absolute line break offset: the start of the open statement in the lines before it. */
  starts: Map<number, number>;
  /** Absolute offsets: the line's start and how far it has been read (readLine). */
  line: (LineRead & { start: number }) | null;
  /** Absolute offsets: a statement's start, its first word and where reading it stopped. */
  word: { start: number; word: string; end: number } | null;
  tally: Tally | null;
  inScan: InScanState | null;
}

const memos = new WeakMap<StatementInput, Memo>();

function memoOf(input: StatementInput): Memo {
  let memo = memos.get(input);
  if (!memo)
    memos.set(
      input,
      (memo = { starts: new Map(), line: null, word: null, tally: null, inScan: null }),
    );
  return memo;
}

/**
 * Offset (negative or 0) where the open statement before the input position starts: after the
 * last period outside literals and comments (lastPeriod), or the input start.
 */
function openStatementStart(input: StatementInput): number {
  const memo = memoOf(input);
  const line = currentLine(input, memo);
  const start = line.period === null ? startAt(input, memo, line.start - 1) : line.period + 1;
  return start - input.pos;
}

/** The input position's line read up to it, going on from the last read when it is the same line. */
function currentLine(input: StatementInput, memo: Memo): LineRead & { start: number } {
  const base = input.pos;
  let line = memo.line;
  if (!line || line.i > base || breakBetween(input, line.i - base)) {
    const start = base + lineBreakBefore(input, 0, -base - 1) + 1;
    line = memo.line = { start, i: start, period: null };
  }
  shift(line, -base);
  readLine(input, line, 0);
  shift(line, base);
  return line;
}

/** Moves the offsets of `read` by `by` (between absolute and relative to the input position). */
function shift(read: LineRead, by: number) {
  read.i += by;
  if (read.template) read.template.i += by;
  if (read.period !== null) read.period += by;
  if (read.trail !== undefined) read.trail += by;
}

/** Whether a line break lies from `from` (relative) to the input position. */
function breakBetween(input: Chars, from: number) {
  for (let i = from; i < 0; i++) if (input.peek(i) === NEWLINE) return true;
  return false;
}

/**
 * The start (absolute) of the statement open at the line break `brk` (absolute; -1 before the
 * input start), read back a line at a time.
 */
function startAt(input: StatementInput, memo: Memo, brk: number): number {
  const base = input.pos;
  let end = brk - base;
  let start = memo.starts.get(brk);
  while (start === undefined) {
    if (input.peek(end) === -1) start = base + end + 1;
    else {
      const lineBreak = lineBreakBefore(input, end, -base - 1);
      const period = lastPeriod(input, lineBreak + 1, end);
      end = lineBreak;
      start = period === null ? memo.starts.get(base + end) : base + period + 1;
    }
  }
  memo.starts.set(brk, start);
  return start;
}

/**
 * A line read for the periods that end statements: it stands at `i`; `period` is the last period
 * before, and `braced` the last one before the first `}` without its `{` (undefined before one).
 */
interface LineRead {
  i: number;
  period: number | null;
  braced?: number | null;
  /** The template the last read stopped in: going on reads on in it, not again from its start. */
  template?: TemplateRead | undefined;
  /** Where the pragmas (and blanks) that end the code read so far start (codeEnd), or undefined. */
  trail?: number | undefined;
}

/**
 * Reads the line on from `read.i` up to `to`, outside literals and comments. A line may start
 * inside a template's embedded expression, which goes on across lines: a `}` without its `{` ends
 * it, and template text follows, up to the template's `|`. Text the read skips past `to` is read
 * again when it goes on: going on reads what one read up to the new end reads.
 */
function readLine(input: Chars, read: LineRead, to: number): void {
  while (read.i < to) {
    const i = read.i;
    const c = input.peek(i);
    // A pragma, literal or comment is read whole first: a `}` or `|` in it is no template.
    const next = read.template ? i : skipCode(input, c, i, to);
    if (next !== i) {
      if (next >= to) return;
      read.trail = c === HASH ? (read.trail ?? i) : undefined;
      read.i = next;
      continue;
    }
    const template = templateAt(read, c, i);
    if (template) {
      if (!templateRead(input, read, template, to)) return;
      continue;
    }
    readChar(read, c, i);
  }
}

/** Reads the code character `c` at `i` (readLine): a period, or code that ends a pragma run. */
function readChar(read: LineRead, c: number, i: number) {
  if (c === PERIOD) read.period = i;
  if (!isLineSpace(c)) read.trail = undefined;
  read.i = i + 1;
}

/**
 * The template the line read stands in: the open one, or one that `c` at `i` starts (`|`, or a
 * `}` ending an expression begun on a line before, template text following it).
 */
function templateAt(read: LineRead, c: number, i: number) {
  if (read.template) return read.template;
  if (c === RBRACE && read.braced === undefined) read.braced = read.period;
  if (c === RBRACE || c === PIPE) read.template = { i: i + 1, depth: 1 };
  return read.template;
}

/** Reads on in the line's open template (readLine): whether it ended before `to`. */
function templateRead(input: Chars, read: LineRead, template: TemplateRead, to: number) {
  const end = goOnInTemplate(input, template, to);
  if (end === null || end >= to) {
    read.i = template.i;
    return false;
  }
  read.template = undefined;
  read.trail = undefined;
  read.i = end;
  return true;
}

/**
 * Offset of the last period in the code from `from` to `to` (readLine), or null. The offsets are
 * negative (before the input position), so -1 cannot mean "none".
 */
function lastPeriod(input: Chars, from: number, to: number): number | null {
  const read: LineRead = { i: from, period: null };
  readLine(input, read, to);
  return read.period;
}

/**
 * Offset where the line from `start` to its line break `end` turns into pragmas, a comment (a `"`
 * one, or all of a `*` line) or both, read as readLine reads it, past literals and templates; or
 * `end`. The pragmas at the end of a line stand between its code and the next line, as comments do.
 */
export function codeEnd(input: Chars, start: number, end: number): number {
  const read: LineRead = { i: start, period: null };
  readLine(input, read, end);
  // The read stops before what it would skip up to `end`: a comment, or a pragma ending the line.
  const i = read.i;
  if (i < end && !commentAt(input, i) && pragmaEnd(input, i, end + 1) !== end) return end;
  return read.trail ?? i;
}

/**
 * Offset of the last period from `from` to `to` (readLine) that ends a statement however the line
 * starts, in code or in an embedded expression (where a period ends the statement too), or null:
 * one before the first `}` without its `{`, the only character the two read differently. Reuse
 * stops and restarts only there, so the text before the line never decides where.
 */
function boundaryPeriod(text: Chars, from: number, to: number): number | null {
  const read: LineRead = { i: from, period: null };
  readLine(text, read, to);
  return read.braced === undefined ? read.period : read.braced;
}

/** Counts items up to the input position, including a word crossing it. */
function currentTally(input: StatementInput): Tally {
  const memo = memoOf(input);
  const base = input.pos;
  const prior = memo.tally;
  let tally =
    prior && prior.state !== 'cut' && prior.at <= base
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
    limit: 0,
    depth: tally.depth,
    query: tally.query,
    state: 'ready',
  };
  scanItems(input, scan, (item) => count(tally, item));
  tally.at = base + scan.i;
  tally.depth = scan.depth;
  tally.query = scan.query;
  tally.state = scan.state;
}

const newTally = (start: number): Tally => ({
  at: start,
  depth: 0,
  query: 0,
  state: 'ready',
  first: undefined,
  prev: undefined,
  chain: undefined,
  open: 0,
});

/** Counts `item` into the tally: its first item, chain word and open CASE expressions. */
function count(tally: Tally, item: string): void {
  if (item === ':') {
    tally.chain ??= tally.prev;
    return;
  }
  if (tally.first === undefined) tally.first = item;
  if (item === 'case' && !CASE_ADDITION.has(tally.prev)) tally.open++;
  else if (item === 'end' && tally.open > 0) tally.open--;
  tally.prev = item;
}

/**
 * Where an incremental parse may reuse nodes again after a change that ends at `from` (absolute
 * offsets in `text`, up to `to`): after the last boundary period (boundaryPeriod) of the first line
 * after the change's that holds one. A token after it looks behind at most to the start of that
 * line (the statement scans above stop there; the other look behinds end at the previous code
 * character), so it reads only text the change left alone. Brackets the change left open do not
 * reach past that period either: it ends them (MissingClose in abap.grammar). Literals, comments
 * and template text end at their line's end, so the line reads the same whatever the change did
 * before it, and the scan reads only from the change on: one scan per change, however many.
 */
export function reuseStart(text: Chars, from: number, to: number): number {
  // Skip the line the change ends in, even when it ends at the line start: the change may have
  // turned a `*` comment line into code, which the old tokens behind it did not look past.
  for (let line = lineEnd(text, from, to) + 1; line < to;) {
    const end = lineEnd(text, line, to);
    const period = boundaryPeriod(text, line, end);
    if (period !== null) return period + 1;
    line = end + 1;
  }
  return to;
}

/**
 * Where an incremental parse must stop reusing nodes before a change that starts at `to`: after
 * the last boundary period (boundaryPeriod) before it, so the statement the change is in parses
 * anew, but not before `min`, reading no line that starts before it. Its tokens look ahead across
 * the change (a block word reads the words after it, SELECT its whole statement), and Lezer
 * records that on the nodes before them only when no comment lies between: a node reduced at a
 * token behind a comment keeps the look-ahead the parse had before that token (Stack.storeNode
 * moves the look-ahead record behind the node with the comment). Reused nodes lose theirs too
 * (Stack.useNode does not raise the parse's look-ahead to theirs).
 */
export function reuseEnd(text: Chars, to: number, min = 0): number {
  let end = to;
  for (;;) {
    let line = end;
    while (line > 0 && text.peek(line - 1) !== NEWLINE) {
      if (line <= min) return min;
      line--;
    }
    const period = boundaryPeriod(text, line, end);
    if (period !== null) return period + 1;
    if (line <= min) return min;
    end = line - 1;
  }
}

/**
 * The open statement's first word, lower case, up to a hyphen (`selection` for SELECTION-SCREEN),
 * or ''. Asked again in the same statement, it reads only the text since: a long line of keywords
 * would otherwise be read from its start for each.
 */
export function statementWord(input: StatementInput): string {
  const memo = memoOf(input);
  const base = input.pos;
  const start = base + openStatementStart(input);
  const known = memo.word;
  if (known?.start === start && known.end < base) return known.word;
  const { word, end } = firstWord(input, start - base);
  // A word read up to the input position may go on after it: no memo.
  memo.word = { start, word, end: end < 0 ? base + end : Infinity };
  return word;
}

/** The word at `start` (relative) after blanks and comments, up to a hyphen, or '', and its end. */
function firstWord(input: Chars, start: number) {
  const i = skipBlank(input, start, 0);
  return i >= 0 ? { word: '', end: i } : readLowerWord(input, i);
}

/**
 * The word before the colon of the open chained statement (`call` in `CALL: METHOD a, METHOD b`),
 * or undefined.
 */
export function chainWord(input: StatementInput): string | undefined {
  return currentTally(input).chain;
}

export function inSqlCase(input: StatementInput): boolean {
  const tally = currentTally(input);
  return SQL_STATEMENTS.has(tally.first) || tally.open > 0;
}

const OPERAND_JOIN = new Set([MINUS, GT, TILDE, AT_SIGN, LT, STAR, SLASH, PLUS, BACKSLASH, BANG]);

type FrameKind = 'root' | 'paren' | 'bracket' | 'template';

/**
 * Per-frame phase of the `comparisonInContext` scanner, tracking whether `IN` at offset 0 is a
 * range-table comparison operator (`IF x IN lt`, `WHERE a + b IN r`) rather than a clause keyword
 * (`FOR x IN itab`, `LOOP AT ... IN ...`):
 * - `'other'`: outside a condition clause (or after a symbol that resets the clause).
 * - `'otherOperand'`: just finished an operand outside a condition clause.
 * - `'expectOperand'`: inside a condition clause (`IF`/`WHERE`/`AND`/`OR`/`NOT`/...) awaiting an operand.
 * - `'afterParen'`: just entered an opening `(` frame (may begin a parenthesized predicate).
 * - `'condOperand'`: just finished an operand in a condition clause (`IN` next is a comparison).
 * - `'maybeCond'`: just finished a first operand after `(`; transitions to `'condOperand'` if continued.
 */
type FramePhase =
  | 'other'
  | 'otherOperand'
  | 'expectOperand'
  | 'afterParen'
  | 'condOperand'
  | 'maybeCond';

interface InScanFrame {
  kind: FrameKind;
  phase: FramePhase;
}

interface InScanState {
  start: number;
  at: number;
  mode: 'code' | 'template';
  spaced: boolean;
  frames: InScanFrame[];
  constructorAt: number;
}

const isCondPhase = (p: FramePhase): boolean =>
  p === 'expectOperand' || p === 'afterParen' || p === 'condOperand' || p === 'maybeCond';

const isOperandPhase = (p: FramePhase): boolean =>
  p === 'otherOperand' || p === 'condOperand' || p === 'maybeCond';

const isCondOperand = (p: FramePhase): boolean => p === 'condOperand' || p === 'maybeCond';

const toOperandPhase = (p: FramePhase): FramePhase =>
  isCondPhase(p) ? 'condOperand' : 'otherOperand';

/** Reads a lower-cased ASCII word starting at `i`, up to `0`. */
function readLowerWord(input: Chars, i: number) {
  let word = '';
  let end = i;
  for (let c = input.peek(end); end < 0 && isWord(c); c = input.peek(++end)) {
    word += String.fromCharCode(fold(c));
  }
  return { word, end };
}

/** Constructor operators: a type (or `#`) and `(` directly follow them. */
export const CONSTRUCTOR_OPERATOR_SET: ReadonlySet<string> = new Set([
  'new',
  'value',
  'conv',
  'corresponding',
  'cast',
  'ref',
  'exact',
  'reduce',
  'filter',
  'cond',
  'switch',
]);

const ARITH_WORDS = new Set(['div', 'mod', 'bit-and', 'bit-or', 'bit-xor']);
const EXPR_ARITH_OPS = new Set([PLUS, MINUS, STAR, SLASH]);

/** Characters of a type name besides word characters: `/ns/t`, `zcl=>t`, `zif~t`, `s-t`. */
export const isTypeChar = (c: number) =>
  c === SLASH || c === EQUALS || c === GT || c === TILDE || c === MINUS;

/** Offset of the constructor argument list before IN, or 0 if absent. */
function constructorParen(input: Chars, end: number): number {
  const start = skipBlank(input, end, 0);
  if (start <= end || start >= 0) return 0;
  const first = input.peek(start);
  if (first === HASH) return input.peek(start + 1) === LPAREN ? start + 1 : 0;
  if (!isWord(first) && first !== SLASH) return 0;
  let i = start;
  const max = Math.min(start + HEADER_LIMIT, 0);
  while (i < max && (isWord(input.peek(i)) || isTypeChar(input.peek(i)))) i++;
  return i < 0 && input.peek(i) === LPAREN ? i : 0;
}

/** Reads a lower-cased word in `comparisonInContext`, including hyphenated `BIT-*` operators. */
function readInWord(input: Chars, i: number): InWordToken {
  const first = readLowerWord(input, i);
  if (first.word === 'bit' && first.end + 1 < 0 && input.peek(first.end) === MINUS) {
    const rest = readLowerWord(input, first.end + 1);
    if (rest.word) return { word: `bit-${rest.word}`, end: rest.end };
  }
  return first;
}

interface InWordToken {
  word: string;
  end: number;
}

const isAwaitingOperand = (p: FramePhase): boolean => p === 'expectOperand' || p === 'afterParen';

/** Updates the top `comparisonInContext` frame for a word token. */
function stepInWord(
  input: Chars,
  token: InWordToken,
  scan: InScanState,
  conditionWords: ReadonlySet<string>,
): void {
  const top = scan.frames.at(-1)!;
  if (isOperandPhase(top.phase) && !scan.spaced) return;
  const isCond = conditionWords.has(token.word);
  const paren = CONSTRUCTOR_OPERATOR_SET.has(token.word) ? constructorParen(input, token.end) : 0;
  if (paren) scan.constructorAt = paren;
  if (isAwaitingOperand(top.phase)) {
    if (paren || token.word === 'not' || token.word === 'bit-not') top.phase = 'expectOperand';
    else top.phase = top.phase === 'afterParen' && isCond ? 'maybeCond' : 'condOperand';
    return;
  }
  if (isCondOperand(top.phase) && ARITH_WORDS.has(token.word)) {
    top.phase = 'expectOperand';
    return;
  }
  if (isCond) top.phase = 'expectOperand';
  else top.phase = top.phase === 'maybeCond' ? 'condOperand' : 'otherOperand';
}

const OPERAND_STARTS = new Set([AT_SIGN, LT, BANG, SLASH, HASH]);

/** Handles `(`, `[`, `)`, `]` in `comparisonInContext`, returning whether `c` was a bracket. */
function stepInBracket(frames: InScanFrame[], c: number, constructor: boolean): boolean {
  if (c === LPAREN || c === LBRACKET) {
    frames.push(
      c === LPAREN
        ? { kind: 'paren', phase: constructor ? 'other' : 'afterParen' }
        : { kind: 'bracket', phase: 'other' },
    );
    return true;
  }
  if (c !== RPAREN && c !== RBRACKET) return false;
  if (frames.length > 1 && frames.at(-1)!.kind !== 'template') {
    frames.pop();
    const top = frames.at(-1)!;
    top.phase = toOperandPhase(top.phase);
  } else {
    frames.at(-1)!.phase = 'other';
  }
  return true;
}

const isStaticSelectorAt = (input: Chars, i: number, c: number) =>
  c === EQUALS && input.peek(i + 1) === GT;

const continuesInOperand = (phase: FramePhase, spaced: boolean, c: number) =>
  (!spaced && isOperandPhase(phase) && OPERAND_JOIN.has(c)) ||
  (!isOperandPhase(phase) && OPERAND_STARTS.has(c));

/** Handles binary arithmetic/string operators (`+`, `-`, `*`, `/`, `**`, `&&`) in `stepInSymbol`. */
function stepInArith(input: Chars, i: number, top: InScanFrame, c: number): number | null {
  if (!isCondOperand(top.phase)) return null;
  if ((c === AMPERSAND || c === STAR) && input.peek(i + 1) === c) {
    top.phase = 'expectOperand';
    return i + 2;
  }
  if (EXPR_ARITH_OPS.has(c)) {
    top.phase = 'expectOperand';
    return i + 1;
  }
  return null;
}

function stepInOperandSymbol(input: Chars, i: number, scan: InScanState, c: number): number | null {
  const top = scan.frames.at(-1)!;
  if (!scan.spaced && isOperandPhase(top.phase) && isStaticSelectorAt(input, i, c)) return i + 2;
  if (!isOperandPhase(top.phase) && (c === PLUS || c === MINUS)) return i + 1;
  if (continuesInOperand(top.phase, scan.spaced, c)) {
    top.phase = toOperandPhase(top.phase);
    return i + 1;
  }
  return stepInArith(input, i, top, c);
}

/** Updates the `comparisonInContext` frame stack for a non-word, non-literal symbol. */
function stepInSymbol(input: Chars, i: number, scan: InScanState): number {
  const c = input.peek(i);
  const top = scan.frames.at(-1)!;
  if (c === RBRACE && top.kind === 'template') {
    scan.frames.pop();
    scan.mode = 'template';
    return i + 1;
  }
  if (stepInBracket(scan.frames, c, scan.constructorAt === i)) return i + 1;
  const next = stepInOperandSymbol(input, i, scan, c);
  if (next !== null) return next;
  top.phase = 'other';
  return i + 1;
}

/** Scans template literal text from `i` up to `0`, updating `scan` when `{`, `|`, or `\n` is hit. */
function stepInTemplateText(input: Chars, i: number, scan: InScanState): number {
  let pos = i;
  while (pos < 0) {
    const c = input.peek(pos);
    if (c === BACKSLASH && pos + 1 < 0 && input.peek(pos + 1) !== NEWLINE) {
      pos += 2;
      continue;
    }
    if (c === LBRACE) {
      scan.mode = 'code';
      scan.frames.push({ kind: 'template', phase: 'other' });
      scan.spaced = true;
      return pos + 1;
    }
    if (c === PIPE || c === NEWLINE) {
      scan.mode = 'code';
      if (c === PIPE) {
        const top = scan.frames.at(-1)!;
        top.phase = toOperandPhase(top.phase);
      }
      scan.spaced = false;
      return pos + 1;
    }
    pos++;
  }
  return pos;
}

/** Advances `scan` by one ABAP token at `i` (outside template text) and returns the next offset. */
function stepInCode(
  input: Chars,
  i: number,
  scan: InScanState,
  conditionWords: ReadonlySet<string>,
): number {
  const afterBlank = skipBlank(input, i, 0);
  if (afterBlank > i) {
    scan.spaced = true;
    return afterBlank;
  }
  const c = input.peek(i);
  const afterPragma = c === HASH ? pragmaEnd(input, i, 0) : i;
  if (afterPragma > i) {
    scan.spaced = true;
    return afterPragma;
  }
  if (c === QUOTE || c === BACKQUOTE) {
    const top = scan.frames.at(-1)!;
    top.phase = toOperandPhase(top.phase);
    scan.spaced = false;
    return skipLiteral(input, i, 0);
  }
  if (c === PIPE) {
    scan.mode = 'template';
    scan.spaced = false;
    return i + 1;
  }
  if (isWord(c)) {
    const token = readInWord(input, i);
    stepInWord(input, token, scan, conditionWords);
    scan.spaced = false;
    return token.end;
  }
  const next = stepInSymbol(input, i, scan);
  scan.spaced = false;
  return next;
}

/**
 * Whether the token immediately before the input position (0) is a single operand following a
 * condition keyword (e.g. `IF`, `WHERE`, `AND`) or `(`, using memoized forward lexical scanning
 * over comments, pragmas, literals, nested template interpolations, and balanced groups.
 */
export function comparisonInContext(
  input: StatementInput,
  conditionWords: ReadonlySet<string>,
): boolean {
  const memo = memoOf(input);
  const base = input.pos;
  const start = base + openStatementStart(input);
  let scan = memo.inScan;
  if (scan?.start !== start || scan.at > base) {
    scan = {
      start,
      at: start,
      constructorAt: 0,
      mode: 'code',
      spaced: true,
      frames: [{ kind: 'root', phase: 'other' }],
    };
    memo.inScan = scan;
  }
  // Offsets are relative to the IN being classified, never to an earlier memoized scan.
  scan.constructorAt = 0;
  let i = scan.at - base;
  while (i < 0) {
    i =
      scan.mode === 'template'
        ? stepInTemplateText(input, i, scan)
        : stepInCode(input, i, scan, conditionWords);
  }
  scan.at = base + i;
  return scan.mode === 'code' && isCondOperand(scan.frames.at(-1)!.phase);
}
