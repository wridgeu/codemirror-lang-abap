import {
  BACKQUOTE,
  BACKSLASH,
  COLON,
  COMMA,
  DQUOTE,
  HASH,
  LBRACE,
  LBRACKET,
  LPAREN,
  NEWLINE,
  PERIOD,
  PIPE,
  QUOTE,
  RBRACE,
  RBRACKET,
  RPAREN,
  type Chars,
  commentAt,
  fold,
  isQuote,
  isSpace,
  lineEnd,
  pragmaEnd,
} from './chars.ts';
import { wordSet } from './entries.ts';

// What only the whole statement tells: whether SELECT / WITH open a loop. The statement is read once
// up to its period and put down in outline (statementOutline).

/** The first words of ABAP SQL statements. */
export const SQL_STATEMENTS = wordSet('select with open update modify insert delete merge');

/** Statements that declare parameters, by their first word. */
export const PARAMETER_STATEMENTS = wordSet(
  'methods class-methods events class-events form function',
);
/** Words before CASE that make it an addition (IGNORING CASE), not a CASE expression. */
export const CASE_ADDITION = wordSet('ignoring respecting upper lower');
/** Constructor operators: a type (or `#`) and `(` directly follow them. */
export const CONSTRUCTOR_OPERATOR_SET = wordSet(
  'new value conv corresponding cast ref exact reduce filter cond switch',
);
/** Set operators that combine SELECT results. */
export const SET_OPERATORS = wordSet('union intersect except');

/** Offset after the `'` or backquote literal at `offset`: a doubled quote is part of it. */
function literalEnd(input: Chars, offset: number) {
  const quote = input.peek(offset);
  let i = offset + 1;
  for (let c = input.peek(i); c !== NEWLINE && c !== -1; c = input.peek(++i)) {
    if (c !== quote) continue;
    if (input.peek(i + 1) !== quote) return i + 1;
    i++;
  }
  return i;
}

/** Offset after the literal, comment or pragma at `offset` in code, or `offset` without one. */
function textEnd(input: Chars, offset: number) {
  const c = input.peek(offset);
  if (c === QUOTE || c === BACKQUOTE) return literalEnd(input, offset);
  if (c === HASH) return pragmaEnd(input, offset);
  return commentAt(input, offset) ? lineEnd(input, offset) : offset;
}

/**
 * Offset after the string template at `offset`. Its text ends at the line end, an embedded
 * expression at a period, which ends the statement whatever is open (MissingClose in abap.grammar).
 * Templates and embedded expressions nest by turns, without bound: a loop, with odd depths in
 * template text and even ones in expressions.
 */
function templateEnd(input: Chars, offset: number) {
  let i = offset + 1;
  let depth = 1;
  while (depth > 0) {
    const c = input.peek(i);
    if (c === -1) break;
    if (depth % 2 === 1) {
      if (c === LBRACE) depth++;
      else if (c === PIPE || c === NEWLINE) depth--;
      i += c === BACKSLASH && input.peek(i + 1) !== NEWLINE ? 2 : 1;
    } else {
      if (c === PERIOD) break;
      if (c === PIPE) depth++;
      else if (c === RBRACE) depth--;
      i = Math.max(textEnd(input, i), i + 1);
    }
  }
  return i;
}

const WORD_ENDS = new Set([
  LPAREN,
  RPAREN,
  LBRACKET,
  RBRACKET,
  COMMA,
  COLON,
  PERIOD,
  QUOTE,
  BACKQUOTE,
  PIPE,
  DQUOTE,
  -1,
]);

/** The characters from `offset` in lower case, up to a blank, bracket, comma, colon, period or literal. */
function wordAt(input: Chars, offset: number) {
  let word = '';
  for (let c = input.peek(offset); !isSpace(c) && !WORD_ENDS.has(c);) {
    word += String.fromCharCode(fold(c));
    c = input.peek(offset + word.length);
  }
  return word;
}

// What the words directly before `(` that tell a loop from a single row are in an outline.
const AGGREGATE = '(agg)';
const OVER = '(over)';
const FUNCTIONS: ReadonlyMap<string, string> = new Map([
  ...Array.from(
    wordSet('avg count max min sum string_agg product median stddev var corr corr_spearman'),
    (word) => [word, AGGREGATE] as const,
  ),
  ['over', OVER],
]);
const isFunction = (item: string) => item === AGGREGATE || item === OVER;
// What stands before brackets whose functions are not the query's: ABAP, and the measures of a source.
const OWN_FUNCTIONS = wordSet('@ hierarchy_descendants_aggregate hierarchy_ancestors_aggregate');

/**
 * Reads the statement from `offset` to its period, without comments and the colon of a chain.
 *
 * @yields its brackets and commas, `'` for a literal or template, AGGREGATE and OVER, and the other
 * words in lower case (`t~a`, `@lv`, `<=`)
 */
function* statementItems(input: Chars, offset: number) {
  let i = offset;
  for (let c = input.peek(i); c !== PERIOD && c !== -1; c = input.peek(i)) {
    if (isSpace(c)) {
      i++;
      continue;
    }
    const end = c === PIPE ? templateEnd(input, i) : textEnd(input, i);
    if (end > i) {
      if (isQuote(c)) yield "'";
      i = end;
      continue;
    }
    const word = wordAt(input, i);
    i += word.length || 1;
    // A sign may stand before a function: `-SUM( a )`.
    if (word) yield (input.peek(i) === LPAREN && FUNCTIONS.get(word.replace(/^[-+]/u, ''))) || word;
    else if (c !== COLON) yield String.fromCharCode(c);
  }
}

// shortcut: a longer statement opens no loop (the longest SELECT found in real code has 4,184
// characters), or every SELECT of a text without periods would read to its end. Raise it when real
// statements get there.
const STATEMENT_LIMIT = 10_000;

/**
 * The outline of the statement from `offset` to its period: its items between blanks, a bracket
 * group as `()`. What follows the SELECT of `SELECT a, SUM( b ) FROM t INTO TABLE @DATA(lt).` gives
 * ` a , (agg) () from t into table @data () `. Of the items in brackets only AGGREGATE and OVER
 * show, but not those of a subquery, of OWN_FUNCTIONS or in `[ ]`. '' if the statement is too long.
 */
export function statementOutline(input: Chars, offset: number) {
  const end = offset + STATEMENT_LIMIT;
  let cut = false;
  const statement: Chars = {
    peek(i) {
      cut ||= i >= end;
      return cut ? -1 : input.peek(i);
    },
  };
  let outline = ' ';
  // For each open bracket, whether the functions in it show.
  const groups: boolean[] = [];
  let before = '';
  for (const item of statementItems(statement, offset)) {
    const shows = groups.at(-1) ?? true;
    if (item === ')' || item === ']') groups.pop();
    else if (item === '(' || item === '[') {
      if (groups.length === 0) outline += '() ';
      groups.push(shows && item === '(' && !OWN_FUNCTIONS.has(before));
    } else if (groups.length === 0) outline += `${item} `;
    else if (item === 'select') groups[groups.length - 1] = false;
    else if (shows && isFunction(item)) outline += `${item} `;
    before = item;
  }
  return cut ? '' : outline;
}

// How the clauses start that can follow INTO and its target: those with two words, and those with one,
// which an internal table may be called too.
const PHRASES = [
  'group by',
  'order by',
  'up to',
  'for all',
  'package size',
  'client specified',
  'using client',
  'bypassing buffer',
  'privileged access',
].join('|');
const WORDS = [
  'from',
  'where',
  'having',
  'offset',
  'connection',
  'options',
  '%_hints',
  ...SET_OPERATORS,
].join('|');
// `INTO TABLE lt`, also `INTO TABLE where WHERE a = 1`, but not `INTO table WHERE a = 1`, which
// fills a structure called `table`.
const TABLE = '(?:corresponding fields of )?table ';
const INTO_TABLE = new RegExp(
  ` appending ${TABLE}| into ${TABLE}(?!$|(?:${PHRASES}) |(?:${WORDS}) (?!$|(?:${WORDS}|${PHRASES}) ))`,
  'u',
);
// PACKAGE SIZE with its number.
const PACKAGES = / package size (?!into |$)/u;
// Columns after BY, which may be called so too (`ORDER BY a package size DESCENDING`), and the clauses
// behind them up to a target, which PACKAGE SIZE can follow again.
const BY_COLUMNS = / by (?:(?!(?:into|appending) )\S+ )*/gu;
// `SUM( a )`, but not the window function `SUM( a ) OVER( )`.
const SINGLE_ROW = /\(agg\) (?!(?:\(\) )?\(over\) )/u;
const SET_OPERATION = new RegExp(
  ` (?:${[...SET_OPERATORS].join('|')}) (?:all |distinct )?(?:select|\\(\\)) `,
  'u',
);

/**
 * Whether the SELECT with the outline `outline` of what follows it opens a loop (needs ENDSELECT):
 * not with SINGLE, not into an internal table unless in packages, and not for the one row of
 * aggregate functions without GROUP BY (several queries give several rows). Without FROM it is no
 * SELECT statement at all.
 */
export function isSelectLoop(outline: string) {
  const from = outline.indexOf(' from ');
  if (from < 0 || outline.startsWith(' single ')) return false;
  const into = outline.search(INTO_TABLE);
  // Not columns called so before both clauses: `SELECT package size FROM t INTO TABLE lt`.
  if (into >= 0) {
    return PACKAGES.test(outline.slice(Math.min(from, into)).replaceAll(BY_COLUMNS, ' '));
  }
  return outline.includes(' group by ') || SET_OPERATION.test(outline) || !SINGLE_ROW.test(outline);
}

/** Whether the main query of WITH, after its common table expressions, opens a loop. */
export const isWithLoop = (outline: string) =>
  isSelectLoop(/ select( .*)/u.exec(outline)?.[1] ?? '');
