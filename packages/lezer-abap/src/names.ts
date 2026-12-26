import type { InputStream } from '@lezer/lr';

import {
  AMPERSAND,
  AT_SIGN,
  BANG,
  EQUALS,
  GT,
  HASH,
  LPAREN,
  LT,
  MINUS,
  PLUS,
  QUESTION,
  RBRACE,
  SLASH,
  STAR,
  TILDE,
  atLineStart,
  endsOperand,
  isQuote,
  isSpace,
  isStart,
  isWord,
  nameStartsAt,
  nextWord,
  skipBlank,
} from './chars.ts';
import { type Context, afterKeyword, firstBefore } from './context.ts';
import {
  BLOCK,
  type Entry,
  KEYWORD,
  OPERATOR_WORD,
  TYPE,
  type Word,
  entryAt,
  findEntry,
  wordSet,
} from './entries.ts';
import { KEYWORD_TYPES } from './keywords.ts';
import { CONSTRUCTOR_OPERATOR_SET, PARAMETER_STATEMENTS, SQL_STATEMENTS } from './statement.ts';
import { selectorAt } from './symbols.ts';

// Whether a keyword is used as a name. ABAP reserves no words: `method = 1`, `CLEAR: type.` and
// `SORT lt BY name` name data. The tokens before the word (its context) and the text after it tell.
// Words directly before `(` or a selector never get here (contextFreeTerm in tokens.ts).

// Characters before `=` in a compound assignment: `+=`, `-=`, `*=`, `/=`, `?=` and `&&=`.
const COMPOUND_ASSIGNMENT = new Set([PLUS, MINUS, STAR, SLASH, QUESTION, AMPERSAND]);

/** Whether the word ending at `end` is assigned to or compared: `=` or a compound assignment follows. */
export function isAssigned(input: InputStream, end: number) {
  let i = skipBlank(input, end);
  while (COMPOUND_ASSIGNMENT.has(input.peek(i))) i++;
  return input.peek(i) === EQUALS;
}

const isTypeChar = (c: number) =>
  isWord(c) || c === SLASH || c === EQUALS || c === GT || c === TILDE || c === MINUS;

// What follows a constructor operator: `#`, or a type directly before `(` (`VALUE #(`, `CONV /ns/t(`,
// `CAST zcl_a=>t(`); not `value = 1`, `out = value name = 2`.
function constructorFollows(input: InputStream, end: number) {
  let i = skipBlank(input, end);
  if (input.peek(i) === HASH) return true;
  const start = i;
  while (isTypeChar(input.peek(i))) i++;
  return i > start && input.peek(i) === LPAREN;
}

const parenFollows = (input: InputStream, end: number) =>
  input.peek(skipBlank(input, end)) === LPAREN;

const wordFollows = (words: string) => {
  const next = wordSet(words);
  return (input: InputStream, end: number) => next.has(nextWord(input, end).word);
};

// Keywords that start an operand where an operator awaits one, by what must follow them:
// constructor operators a type and `(`, ALL / ANY / SOME a subquery, GROUP the SIZE / INDEX of FOR
// GROUPS, an ABAP SQL CASE expression anything that does not end the operand (`x = case.`), and its
// NULL (`THEN NULL ELSE`, `CAST( NULL AS i )`) a keyword that goes on the expression.
// scripts/check-sentences.test.ts tells if one is missing.
const OPERAND_STARTS: ReadonlyMap<string, (input: InputStream, end: number) => boolean> = new Map([
  ...Array.from(CONSTRUCTOR_OPERATOR_SET, (word) => [word, constructorFollows] as const),
  ['all', parenFollows],
  ['any', parenFollows],
  ['some', parenFollows],
  ['group', wordFollows('size index')],
  ['null', wordFollows('when else end as')],
  ['case', (input, end) => !endsOperand(input.peek(skipBlank(input, end)))],
]);

/** Whether the keyword starts an operand (OPERAND_STARTS). */
export const startsOperand = (input: InputStream, { entry, end }: Word) =>
  OPERAND_STARTS.get(entry.word)?.(input, end) === true;

/** Whether a field symbol starts at `i`, maybe half typed (`<f`): a blank follows a comparison. */
function fieldSymbolStartsAt(input: InputStream, i: number) {
  const next = input.peek(i + 1);
  return input.peek(i) === LT && (isWord(next) || next === SLASH);
}

/** The known word at `i`, or null: a name, or a component's structure named like one (`type-x`). */
function wordAt(input: InputStream, i: number): Word | null {
  const entry = entryAt(input, i);
  if (!entry) return null;
  const end = i + entry.word.length;
  return selectorAt(input, end) ? null : { entry, end };
}

const KEYWORD_KINDS: ReadonlySet<number> = new Set([KEYWORD, BLOCK, OPERATOR_WORD]);

/** operandStartsAt for the word at `i`. */
function wordStartsOperand(input: InputStream, i: number) {
  const word = wordAt(input, i);
  // Keywords stand apart from `(`: `f(`.
  if (!word || !KEYWORD_KINDS.has(word.entry.kind) || input.peek(word.end) === LPAREN) return true;
  return startsOperand(input, word) || endsOperand(input.peek(skipBlank(input, word.end)));
}

/**
 * Whether an operand starts at `i`: a literal, a number, a sign, a field symbol, a host
 * variable, a name, maybe escaped, or a keyword that is one there (before a selector, the last of
 * its operand) or that starts one (VALUE #( ), BIT-NOT).
 */
function operandStartsAt(input: InputStream, i: number) {
  const c = input.peek(i);
  if (isStart(c)) return wordStartsOperand(input, i);
  // Not `(`: `BASE lt ( row )` puts a row after a name.
  if (isQuote(c) || c === AT_SIGN || c === BANG || c === MINUS || c === PLUS) return true;
  return isWord(c) || fieldSymbolStartsAt(input, i) || nameStartsAt(input, i);
}

// The signs of KEYWORD_FOLLOWERS for what is no keyword before a word.
const [OPERAND, OPERAND_IN_BRACKETS, PAREN, BRACKET, STATEMENT_START] = [
  '+',
  '(+',
  '(',
  '[',
  '.',
].map((sign) => findEntry(sign)!) as [Entry, Entry, Entry, Entry, Entry];

/** The keyword before a word or the sign for the token there, null for one that has none. */
function entryBefore({ last, keyword, group }: Context) {
  switch (last) {
    case 'keyword':
    case 'chain':
      return keyword;
    case 'operand':
      return group ? OPERAND_IN_BRACKETS : OPERAND;
    case 'paren':
      return PAREN;
    case 'bracket':
      return BRACKET;
    default:
      return null;
  }
}

/**
 * Whether abaplint has the keyword `word` after `before` in a statement that starts like the open
 * one, or in any if that starts with no keyword: `x = a⏎ CALL FUNCTION f` lacks a period.
 */
function follows(context: Context, before: Entry, word: string) {
  const statements = before.followers?.get(word);
  if (!statements) return statements === null;
  const first = firstBefore(context, word);
  return !first || statements.includes(first);
}

/**
 * The word as KEYWORD_FOLLOWERS writes it: with a period where its operand or statement ends behind
 * it. Not one that names nothing in real code: it is rather still to be continued (`INTO TABLE.`).
 */
const written = (input: InputStream, { entry, end }: Word) =>
  entry.name && endsOperand(input.peek(skipBlank(input, end))) ? `${entry.word}.` : entry.word;

// What comes before an operand of its own, apart from an operator (readsAsName): `(`, `[`, `,`, `:`.
const BEFORE_OPERAND: ReadonlySet<Context['last']> = new Set([
  'paren',
  'bracket',
  'comma',
  'chain',
]);

// The keywords that go on after TYPE: `TYPE REF TO`, `TYPE STANDARD TABLE OF`, `CASE TYPE OF`.
const TYPE_WORDS = findEntry('type')!.followers!;

const isTypeKeyword = (word: string) => word === 'type' || word === 'like';

/**
 * Whether a type or a name follows the keyword `word`, TYPE or LIKE, at `i`, so it is one: a name,
 * a type or a word that goes on a type (`TYPE REF TO`); not `type = 1`, `type CA 'E'`. A keyword
 * that also names things is a type (`TYPE timestamp`) only if `named`: `KEY type name` lists names.
 * LIKE takes a data object, whatever its name: `failed LIKE failed`.
 */
function typeFollows(input: InputStream, i: number, word: string, named: boolean) {
  if (!isStart(input.peek(i))) return nameStartsAt(input, i) || fieldSymbolStartsAt(input, i);
  const next = wordAt(input, i);
  if (!next || word === 'like') return true;
  const { entry } = next;
  return (
    entry.kind === TYPE ||
    TYPE_WORDS.has(entry.word) ||
    KEYWORD_TYPES.has(entry.word) ||
    (named && entry.name && !isTypeKeyword(entry.word))
  );
}

/** Whether `word`, ending at `end`, is the keyword TYPE / LIKE with its type: `type TYPE string`. */
const declaresType = (input: InputStream, word: string, end: number, named = false) =>
  isTypeKeyword(word) && typeFollows(input, skipBlank(input, end), word, named);

/** Whether the keyword is a dictionary type named like one, after TYPE: `TYPE timestamp`. */
export const isTypeName = (input: InputStream, context: Context, word: Word) =>
  context.keyword?.word === 'type' &&
  !follows(context, context.keyword, written(input, word)) &&
  !declaresType(input, word.entry.word, word.end);

const COMPARISONS = wordSet('is in between like');

/**
 * Whether IS, IN, BETWEEN or LIKE, maybe negated, compares the keyword `entry` before it: `id IN
 * lt`, `name NOT LIKE 'A%'`; `next` is the word after the keyword.
 */
function isCompared(input: InputStream, context: Context, entry: Entry, next: Word) {
  // `NOT IN`, `FOR INPUT IN BINARY MODE`, and behind a keyword one that no name can follow, as
  // abaplint has it there (else nameInPlace tells): `ALL ENTRIES IN`, `DESCENDING ROWS BETWEEN`.
  const goesOn = entry.followers ? follows(context, entry, next.entry.word) : context.keyword;
  // FOR has a name before IN: `FOR not IN lt`.
  if (goesOn || entry.word === 'for') return false;
  const negated = next.entry.word === 'not';
  const comparison = negated ? wordAt(input, skipBlank(input, next.end)) : next;
  if (!comparison || !COMPARISONS.has(comparison.entry.word)) return false;
  // `IMPORTING in TYPE any` declares a parameter `in`.
  const { word, end } = nextWord(input, comparison.end);
  return !declaresType(input, word, end, true);
}

/**
 * Whether a binary operator word (EQ, CS, MOD, ...) with an operand after it follows a word, which
 * is then that operator's operand (`( value CS 'x' )`), not a keyword: the operator word reads as
 * one too, after the name (operatorWordTerm in tokens.ts). One-letter ones (M, O, Z) are left out:
 * they are common names, or a word half typed (`LIKE LINE O`).
 */
const isBinaryOperator = (input: InputStream, { entry, end }: Word) =>
  entry.kind === OPERATOR_WORD &&
  entry.word.length > 1 &&
  operandStartsAt(input, skipBlank(input, end));

// Keywords that an operand follows: a `+` or `-` after them is its sign, a `*` all columns. Those that
// always stand right behind an operand, like TO, ON and ELSE, are left out: nameBefore asks for none
// there, and elsewhere they name data (`f( to - from )`).
const OPERAND_FOLLOWS = wordSet(`
  and or not equiv between when then where by select distinct single update fields except
`);
const ARITHMETIC = new Set([PLUS, MINUS, STAR, SLASH]);

/**
 * Whether the symbol at `i` is a binary operator after `word`: `>`, `<`, `&&` or an arithmetic one
 * (`total + 1`, `value ** 2`), which a blank follows, unlike a sign (`BY -1`).
 */
function operatorAt(input: InputStream, i: number, word: string) {
  const c = input.peek(i);
  if (c === GT || c === AMPERSAND) return true;
  if (c === LT) return !fieldSymbolStartsAt(input, i);
  const next = input.peek(i + 1);
  if (!ARITHMETIC.has(c) || (!isSpace(next) && next !== STAR)) return false;
  // `WRITE: AT / a`: a new line.
  return c === SLASH ? word !== 'at' : !OPERAND_FOLLOWS.has(word);
}

// Additions after a method name: `METHODS: create IMPORTING ..., read RETURNING ...`.
const METHOD_ADDITIONS = wordSet(
  'importing exporting changing returning raising exceptions redefinition abstract final for',
);

/**
 * Whether the word is the name that the definition word starting its statement declares or calls:
 * `CLASS load`, `FUNCTION result`. In `DATA method TYPE string` METHOD is no such word.
 */
const nameAfterOpener = ({ keyword, before }: Context) =>
  keyword?.opener === true && before!.last === 'start';

/** Whether the text after the word declares it: `name TYPE string`. */
export function isDeclared(input: InputStream, context: Context, { entry, end }: Word) {
  const { group, first } = context;
  const next = wordAt(input, skipBlank(input, end));
  // ABAP SQL declares nothing: `FROM t AS like`, `WHERE ( name LIKE @x )`.
  if (!next || SQL_STATEMENTS.has(first)) return false;
  const { word } = next.entry;
  // `METHODS create IMPORTING`, `METHODS: create ..., type IMPORTING`.
  if (nameAfterOpener(context)) return isTypeKeyword(word) || METHOD_ADDITIONS.has(word);
  // Elsewhere only parameters and REDUCE's INIT: not `SORT lt BY type id`, `KEY type id`, or a
  // statement below an open bracket: `f( IMPORTING⏎ RAISE EXCEPTION TYPE cx.`
  const declares = PARAMETER_STATEMENTS.has(first) || (group && !follows(context, entry, word));
  if (!declares) return false;
  return declaresType(input, word, next.end, entry.name && !isTypeKeyword(entry.word));
}

/** Whether what follows at `i` makes the keyword `word` a name: its type, or an operator. */
function nameBefore(input: InputStream, context: Context, word: Word, i: number) {
  // No statement starts with a name and one of these: `INCLUDE TYPE`, `METHODS in IMPORTING`.
  if (context.last === 'start') return false;
  if (isDeclared(input, context, word)) return true;
  // Right behind an operand it is no operand of an operator: `PERFORM f USING lt ls`, `a EXCEPT *`.
  // Nor is it one behind a keyword that no name can follow: `NO-DISPLAY OPTION CP`.
  if (context.last === 'operand' || context.keyword?.followers === null) return false;
  const { entry } = word;
  const next = wordAt(input, i);
  if (!next) return operatorAt(input, i, entry.word);
  if (isCompared(input, context, entry, next)) return true;
  // A keyword that names nothing in real code rather has a name after it: `LOOP AT lt`.
  return (entry.name || !entry.followers) && isBinaryOperator(input, next);
}

// What must follow the keywords that also name things to go on a statement behind a list of names:
// `WITH KEY a VALUE IS INITIAL`, `GROUP BY a ORDER BY b`, `ORDER BY a OFFSET 5`, `TRANSPORTING a INDEX
// i`. Any other one is one more name there. scripts/check-sentences.test.ts tells if one is missing.
const AFTER_LIST: ReadonlyMap<string, (input: InputStream, end: number) => boolean> = new Map([
  ['type', (input, end) => declaresType(input, 'type', end)],
  ['value', wordFollows('is')],
  ['order', wordFollows('by')],
  ['offset', (input, end) => !nameStartsAt(input, skipBlank(input, end))],
  ['index', (input, end) => operandStartsAt(input, skipBlank(input, end))],
]);

/**
 * Whether the keyword is one more name of a list: `SORT lt BY path name`, `SELECT id object FROM`,
 * `WITH KEY type name`. It is one if it also names things in real code, unless it goes on the
 * statement (AFTER_LIST) and such a statement has it behind an operand.
 */
function inNameList(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  const before = entryBefore(context);
  if (!context.names || !entry.name || !before || startsOperand(input, word)) return false;
  if (context.keyword || !follows(context, before, written(input, word))) return true;
  return !AFTER_LIST.get(entry.word)?.(input, end);
}

const CASE_RESULTS = new Set(['then', 'else']);
const BEFORE_KEY = wordSet('with table');
// The options of FORMAT and WRITE that can have a value: `FORMAT COLOR = c INTENSIFIED = i`.
const OUTPUT_STATEMENTS = new Set(['format', 'write']);
const OUTPUT_OPTIONS = wordSet('color frames hotspot input intensified inverse');

/**
 * Whether the keyword before `=` stays one: `EXCEPTIONS ... OTHERS = 2` (not `others = 1.`), the
 * END of an ABAP SQL CASE, right behind its last result (`ELSE b END = 3`, not `f( start = 1 end =
 * 2 )`), the obsolete `READ TABLE lt WITH KEY = x`, and options where no assignment can stand:
 * those of FORMAT and WRITE and any directly in a template's `{ }` (`{ lv DATE = ISO WIDTH = 10 }`).
 */
function keywordBeforeEquals(context: Context, { word }: Entry) {
  const { last, expression, first, group } = context;
  if (word === 'others') return last !== 'start';
  if (word === 'end') return last === 'operand' && afterKeyword(expression!, CASE_RESULTS);
  if (word === 'key') return first === 'read' && afterKeyword(context, BEFORE_KEY);
  if (group) return group.close === RBRACE;
  return OUTPUT_STATEMENTS.has(first) && OUTPUT_OPTIONS.has(word);
}

/**
 * Whether what follows the keyword makes it a name: assigned to (`method = 1`), before an operator
 * (`total + 1`) or a comparison (`name IS INITIAL`), declared (`name TYPE string`), an operand of
 * its own (`x = total.`, `CLEAR: name,`); or it is in a list of names (`SORT lt BY name`).
 */
export function usedAsName(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  if (isAssigned(input, end)) return !keywordBeforeEquals(context, entry);
  const next = skipBlank(input, end);
  const byNext = endsOperand(input.peek(next))
    ? BEFORE_OPERAND.has(context.last)
    : nameBefore(input, context, word, next);
  return byNext || inNameList(input, context, word);
}

// The first words of statements that hold a query.
const QUERY_STATEMENTS = wordSet('select with open');
const AS = new Set(['as']);

/**
 * Whether FROM starts the sources of a query though a column is still missing before it, `SELECT
 * a, FROM t`: a source follows it. After a column called `from` there is a comma, an operator or a
 * keyword.
 */
function startsSources(input: InputStream, context: Context, { entry, end }: Word) {
  if (entry.word !== 'from' || !QUERY_STATEMENTS.has(context.first)) return false;
  if (afterKeyword(context, AS)) return false;
  const start = skipBlank(input, end);
  const c = input.peek(start);
  if (c === AT_SIGN || c === LPAREN) return true;
  // `FROM +cte`, not `from + 1`.
  const name = c === PLUS ? start + 1 : start;
  return nameStartsAt(input, name) && operandStartsAt(input, name);
}

/** Whether the word is an alias in ABAP SQL, right after its AS. */
export const isSqlAlias = (context: Context) =>
  afterKeyword(context, AS) && SQL_STATEMENTS.has(context.first);

const ASSOCIATIONS = new Set(['associations']);

/** Whether the keyword is the next item of an ABAP SQL list, after its comma: `SELECT a, name`. */
function isSqlItem(input: InputStream, { last, first, group }: Context, word: Word) {
  if (last !== 'comma' || !SQL_STATEMENTS.has(first) || startsOperand(input, word)) return false;
  // `WITH ASSOCIATIONS ( JOIN t AS _a ON ..., JOIN u AS _b ON ... )`.
  return !group || !afterKeyword(group.outer, ASSOCIATIONS);
}

// Keywords after a keyword that are names unless a second word follows them, maybe half typed:
// `LIKE REF TO x`, `LIKE REF T` and `BEGIN OF COMMON PART`, but `LIKE ref` and `BEGIN OF common`.
const CONTINUED: ReadonlyMap<string, string> = new Map([
  ['ref', 'to'],
  ['common', 'part'],
]);

/**
 * Whether a keyword is a name because no abaplint statement that starts like the open one has it
 * where it stands (KEYWORD_FOLLOWERS): `INTO error.`, `LOOP AT keys INTO`, `TYPES BEGIN OF line`,
 * `TYPE REF TO parent.`, and of those that also name things `CONCATENATE a text INTO`, `FILTER #(
 * keys WHERE`. One that starts an operand (`VALUE #(`, `lines(`) is a keyword whatever comes before
 * it, and so is TYPE before a type; first on its line, a word that starts statements rather ends
 * one typed without its period.
 */
function nameInPlace(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  const before = entryBefore(context);
  // One before `=` is left to usedAsName.
  if (!before?.followers || isAssigned(input, end) || startsOperand(input, word)) return false;
  if (context.keyword) {
    if (!follows(context, before, written(input, word))) return true;
    const second = CONTINUED.get(entry.word);
    const next = nextWord(input, end).word;
    return second !== undefined && !(next && second.startsWith(next));
  }
  if (!entry.name || follows(context, before, entry.word)) return false;
  const startsStatement = STATEMENT_START.followers!.has(entry.word) && atLineStart(input);
  return !startsStatement && !declaresType(input, entry.word, end);
}

/**
 * Whether a keyword (or a block word that neither opens nor closes here) is a name: by how it is
 * used, after an operator that awaits an operand, unless it starts it (VALUE #( )), after a word
 * that defines or calls one, or after a keyword it cannot follow. A block word first on a line is
 * read by what follows it alone (goesOn in blocks.ts): it rather ends a statement typed without its
 * period.
 */
export const readsAsName = (input: InputStream, context: Context, word: Word) =>
  !startsSources(input, context, word) &&
  ((context.last === 'operator' && !startsOperand(input, word)) ||
    usedAsName(input, context, word) ||
    nameAfterOpener(context) ||
    isSqlAlias(context) ||
    nameInPlace(input, context, word) ||
    isSqlItem(input, context, word));
