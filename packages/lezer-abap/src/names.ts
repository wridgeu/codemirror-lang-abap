import type { InputStream } from '@lezer/lr';

import {
  AMPERSAND,
  AT_SIGN,
  COMMA,
  EQUALS,
  GT,
  LPAREN,
  LT,
  MINUS,
  PERIOD,
  PLUS,
  QUESTION,
  RBRACE,
  RBRACKET,
  RPAREN,
  SLASH,
  STAR,
  isQuote,
  isSpace,
  isStart,
  isWord,
  lineText,
  nameStartsAt,
  nextWord,
  skipBlank,
  wordEnd,
} from './chars.ts';
import { type Context, IN_FLOW_LOGIC, afterKeyword, goesOnNames } from './context.ts';
import {
  BLOCK,
  type Entry,
  KEYWORD,
  OPERATOR_WORD,
  TYPE,
  WEAK_TYPE,
  type Word,
  entryAt,
  wordSet,
} from './entries.ts';
import { CONSTRUCTOR_OPERATOR_SET, SQL_STATEMENTS } from './statement.ts';
import { selectorAt } from './symbols.ts';

// Whether a keyword is used as a name. ABAP reserves no words: `method = 1`, `CLEAR: type.` and
// `SORT lt BY name` name data. The tokens before the word (its context) and the text after it tell.

/** Whether `c` ends the operand before it: `.`, `,`, `)` or `]`. */
const endsOperand = (c: number) => c === PERIOD || c === COMMA || c === RPAREN || c === RBRACKET;

/** The offset after an offset / length selector (`+1(2)`, `+off`, `(*)`) at `offset`. */
function skipOffsetLength(input: InputStream, offset: number) {
  let i = offset;
  if (input.peek(i) === PLUS && isWord(input.peek(i + 1))) i = wordEnd(input, i + 1);
  if (input.peek(i) !== LPAREN) return i;
  const close = input.peek(i + 1) === STAR ? i + 2 : wordEnd(input, i + 1);
  return close > i + 1 && input.peek(close) === RPAREN ? close + 1 : i;
}

// Characters before `=` in a compound assignment: `+=`, `-=`, `*=`, `/=`, `?=` (and `&&=`).
const COMPOUND_ASSIGNMENT = new Set([PLUS, MINUS, STAR, SLASH, QUESTION, AMPERSAND]);

/**
 * Whether the word ending at `end` is assigned to or compared, also past an offset / length
 * selector: `=` (not `=>` / `==`) or a compound assignment (`+=`, `&&=`, ...) follows.
 */
export function isAssigned(input: InputStream, end: number) {
  let i = skipBlank(input, skipOffsetLength(input, end));
  if (input.peek(i) === AMPERSAND && input.peek(i + 1) === AMPERSAND) i++;
  if (COMPOUND_ASSIGNMENT.has(input.peek(i))) i++;
  const next = input.peek(i + 1);
  return input.peek(i) === EQUALS && next !== GT && next !== EQUALS;
}

// What follows a constructor operator: `#`, or a type directly before `(` (`VALUE #(`, `CONV /ns/t(`,
// `CAST zcl_a=>t(`); not `value = 1`, `out = value name = 2`.
const CONSTRUCTED = /^(?:#|[\w%$/=>~-]+\()/u;
const constructorFollows = (input: InputStream, end: number) =>
  CONSTRUCTED.test(lineText(input, skipBlank(input, end)));

const parenFollows = (input: InputStream, end: number) =>
  input.peek(skipBlank(input, end)) === LPAREN;

const GROUP_COMPONENTS = new Set(['size', 'index']);

// Keywords that start an operand where an operator awaits one, as abaplint's expressions have them
// (scripts/check-words.test.ts), by what must follow them: constructor operators a type and `(`,
// ALL / ANY / SOME a subquery, GROUP the SIZE / INDEX of FOR GROUPS, and an ABAP SQL CASE
// expression anything that does not end the operand (`x = case.`).
const OPERAND_STARTS: ReadonlyMap<string, (input: InputStream, end: number) => boolean> = new Map([
  ...Array.from(CONSTRUCTOR_OPERATOR_SET, (word) => [word, constructorFollows] as const),
  ['all', parenFollows],
  ['any', parenFollows],
  ['some', parenFollows],
  ['group', (input, end) => GROUP_COMPONENTS.has(nextWord(input, end).word)],
  ['case', (input, end) => !endsOperand(input.peek(skipBlank(input, end)))],
]);

/** Whether the keyword starts an operand (OPERAND_STARTS). */
export const startsOperand = (input: InputStream, { entry, end }: Word) =>
  OPERAND_STARTS.get(entry.word)?.(input, end) === true;

/** operandStartsAt for the word at `i`. */
function wordStartsOperand(input: InputStream, i: number) {
  const entry = entryAt(input, i);
  const kind = entry?.kind;
  if (!entry || (kind !== KEYWORD && kind !== BLOCK && kind !== OPERATOR_WORD)) return true;
  const end = i + entry.word.length;
  if (selectorAt(input, end) || (entry.func && input.peek(end) === LPAREN)) return true;
  return startsOperand(input, { entry, end }) || endsOperand(input.peek(skipBlank(input, end)));
}

/**
 * Whether an operand starts at `i`: a literal, a number, a sign, a field symbol, a host
 * variable, a name, or a keyword that is one there (before a selector, the last of its operand)
 * or that starts one (VALUE #( ), BIT-NOT).
 */
function operandStartsAt(input: InputStream, i: number) {
  const c = input.peek(i);
  if (isStart(c)) return wordStartsOperand(input, i);
  // Not `(`: `BASE lt ( row )` puts a row after a name.
  if (isQuote(c) || c === AT_SIGN || c === MINUS || c === PLUS) return true;
  if (c === LT) return isWord(input.peek(i + 1));
  return isWord(c) || nameStartsAt(input, i);
}

/** Whether a keyword that can follow another holds in the open statement (Entry.followers). */
const followsHere = (context: Context, statements: readonly string[] | null | undefined) =>
  statements === null || statements?.includes(context.first) === true;

const followsAsKeyword = (context: Context, entry: Entry, next: string) =>
  followsHere(context, entry.followers?.get(next));

/** Whether a list item stands alone before the word: after `(`, `,` or `:`. */
const startsItem = ({ last }: Context) => last === 'paren' || last === 'comma' || last === 'colon';

// Keywords that follow TYPE: `TYPE REF TO`, `TYPE STANDARD TABLE OF`, `CASE TYPE OF`, ...
export const TYPE_WORDS = wordSet(
  'ref table standard sorted hashed any index line range structure response request of handle',
);
// Keywords that are also the generic types `TYPE data`, `TYPE REF TO object`.
export const GENERIC_TYPES: ReadonlySet<string> = new Set(['data', 'object']);

const isTypeKeyword = (word: string) => word === 'type' || word === 'like';

/**
 * Whether a type or a name follows the keyword `word`, TYPE or LIKE, at `i`, so it is one: a name,
 * a type or a word that goes on a type (`TYPE REF TO`); not `type = 1`, `type CA 'E'`, `KEY type
 * name`. LIKE takes a data object, whatever its name: `failed LIKE failed`.
 */
function typeFollows(input: InputStream, i: number, word: string) {
  const c = input.peek(i);
  if (c === SLASH || c === LPAREN) return true;
  if (c === LT) return isWord(input.peek(i + 1));
  if (!isStart(c)) return false;
  const entry = entryAt(input, i);
  if (!entry || word === 'like') return true;
  return (
    entry.kind === TYPE ||
    entry.kind === WEAK_TYPE ||
    TYPE_WORDS.has(entry.word) ||
    GENERIC_TYPES.has(entry.word)
  );
}

/** Whether `word`, ending at `end`, is the keyword TYPE / LIKE with its type: `type TYPE string`. */
export const declaresType = (input: InputStream, word: string, end: number) =>
  isTypeKeyword(word) && typeFollows(input, skipBlank(input, end), word);

const RAISES = new Set(['raise', 'resumable']);
// Keywords not in KEYWORD_FOLLOWERS (no name can follow them) that still precede TYPE / LIKE:
// `CASTING TYPE`, `DISPLAY LIKE`, `EXTENSION TYPE`. Keywords in KEYWORD_FOLLOWERS (`CASE TYPE`,
// `NOT LIKE`, `BASE TYPE`, ...) are derived automatically from followers.ts.
const KEYWORDS_BEFORE_TYPE = wordSet('casting display extension');

/**
 * Whether the keyword `entry` before TYPE / LIKE (`next`) is one inside a statement: `RAISE
 * EXCEPTION TYPE`, `PROGRAM TYPE` (INSERT REPORT).
 */
function keptBeforeType(context: Context, entry: Entry, next: string) {
  if (entry.word === 'exception') return afterKeyword(context, RAISES);
  return KEYWORDS_BEFORE_TYPE.has(entry.word) || followsAsKeyword(context, entry, next);
}

// Keywords not in KEYWORD_FOLLOWERS that precede IN / IS / BETWEEN: `FOR ALL ENTRIES IN`, `PLACES
// IN`, `ROWS BETWEEN`, `RANGE IN`. Keywords in KEYWORD_FOLLOWERS (`NOT IN`, `EXCEPT IN`,
// `DESTINATION IN`, `VALUE IS`, ...) are derived automatically from followers.ts.
const KEYWORDS_BEFORE_IN = wordSet('entries places rows range');
// Words after IN that make it no comparison: `IN CHARACTER MODE`, `IN UPDATE TASK`, ...
const IN_ADDITIONS = wordSet(
  'character byte text binary legacy group update background program local',
);

/** Whether the keyword `entry` before IS / IN / BETWEEN (`next`) is their operand: `id IN lt`. */
function isCompared(input: InputStream, context: Context, entry: Entry, next: Word) {
  if (KEYWORDS_BEFORE_IN.has(entry.word)) return false; // `ENTRIES IN`
  if (followsAsKeyword(context, entry, next.entry.word)) return false; // `NOT IN`
  const { word, end } = nextWord(input, next.end);
  // `IMPORTING in TYPE any` declares a parameter `in`.
  if (declaresType(input, word, end)) return false;
  return next.entry.word !== 'in' || !IN_ADDITIONS.has(word);
}

/**
 * Whether a binary operator word (EQ, CS, MOD, ...) with an operand after it follows a word, which
 * is then that operator's operand (`IF value CS 'x'`), not a keyword: the operator word reads as
 * one too, after the name (operatorWordTerm in tokens.ts). One-letter ones (M, O, Z) are left out:
 * they are common names (`TO m`).
 */
function isBinaryOperator(input: InputStream, { entry, end }: Word) {
  if (entry.kind !== OPERATOR_WORD || entry.word.length === 1) return false;
  if (selectorAt(input, end) || input.peek(end) === LPAREN) return false;
  return operandStartsAt(input, skipBlank(input, end));
}

// Keywords an operand follows, so a `+` / `-` after them is a sign.
const SIGN_BEFORE = wordSet('then else when to by from in into of return with');
// Keywords a standalone `*` can follow (`SELECT *`, `SELECT SINGLE FOR UPDATE *`, `FIELDS *`).
const STAR_BEFORE = wordSet('select distinct single update fields like type from');

/**
 * Whether the symbol at `i` (after spaces) is a binary operator after `word`: `+` / `-` / `*`
 * before a space, `>`, `<` (not a field symbol) and `&&` (`total + 1`, `value * 2`, `count > 0`).
 */
function operatorAt(input: InputStream, i: number, word: string) {
  const next = input.peek(i + 1);
  switch (input.peek(i)) {
    case GT:
      return true;
    case LT:
      return !isWord(next) && next !== SLASH;
    case AMPERSAND:
      return next === AMPERSAND;
    case STAR:
      return isSpace(next) && !STAR_BEFORE.has(word);
    case PLUS:
    case MINUS:
      return isSpace(next) && !SIGN_BEFORE.has(word);
    default:
      return false;
  }
}

// Additions after a method name: `METHODS: create IMPORTING ..., read RETURNING ...`.
const METHOD_ADDITIONS = wordSet(
  'importing exporting changing returning raising exceptions redefinition abstract final for',
);
const COMPARISONS = new Set(['is', 'in', 'between']);

/**
 * Whether what follows at `i` makes the keyword `entry` a name: TYPE / LIKE (`name TYPE string`),
 * IS / IN / BETWEEN (`id IN lt`), a binary operator, or a method addition in a chained declaration
 * (`METHODS: create IMPORTING ...`).
 */
function nameBefore(input: InputStream, context: Context, entry: Entry, i: number) {
  // No statement starts with a name and one of these: `INCLUDE TYPE`, `METHODS in IMPORTING`.
  if (context.last === 'start' || isSqlAs(context, entry.word)) return false;
  if (!isStart(input.peek(i))) return operatorAt(input, i, entry.word);
  const following = entryAt(input, i);
  if (!following) return false;
  const next = { entry: following, end: i + following.word.length };
  const { word } = following;
  // A chain item starts with the name it declares, whatever follows it.
  const declared = context.last === 'comma' || context.last === 'colon';
  if (isTypeKeyword(word)) {
    if (!isSpace(input.peek(next.end))) return false;
    if (declared) return true;
    return declaresType(input, word, next.end) && !keptBeforeType(context, entry, word);
  }
  if (COMPARISONS.has(word)) {
    return isSpace(input.peek(next.end)) && isCompared(input, context, entry, next);
  }
  return (declared && METHOD_ADDITIONS.has(word)) || isBinaryOperator(input, next);
}

const CALLS = new Set(['call', 'create']);

/**
 * Whether the word is the name a definition word declares (`CLASS load`), calls (`CALL METHOD x`)
 * or, in flow logic, a module (`FIELD a MODULE check`). The definition word starts its statement
 * otherwise: `DATA method TYPE string` and `TYPE REF TO data` use it as a name.
 */
function nameAfterOpener({ keyword, before, block }: Context) {
  if (!keyword?.opener) return false;
  return (
    before!.last === 'start' ||
    afterKeyword(before!, CALLS) ||
    (keyword.word === 'module' && (block.mask & IN_FLOW_LOGIC) !== 0)
  );
}

// Keywords that follow a list of names: `BY name DESCENDING`, `KEY id WITH ...`, `name FROM`.
const AFTER_NAMES = wordSet(`
  ascending descending as nulls into up offset appending bypassing connection union intersect
  except having order group rows places in respecting assigning reference without where from with
  initial alias components using transporting index binary casting step to for and or not is
  default empty unique non-unique sorted hashed client
`);

/**
 * Whether the keyword is one more name of a list (`SORT lt BY path name`, `SELECT id object FROM`)
 * or the name after a keyword that takes one; `key TYPE string` declares, `WITH KEY type name`
 * lists names.
 */
const inNameList = (input: InputStream, context: Context, { entry, end }: Word) =>
  entry.name &&
  !AFTER_NAMES.has(entry.word) &&
  !declaresType(input, entry.word, end) &&
  goesOnNames(context, entry.word);

/**
 * Whether the keyword before `=` stays one: `EXCEPTIONS ... OTHERS = 2` (not `others = 1.`), and
 * the format options directly in a template's `{ }` (`{ lv DATE = ISO WIDTH = 10 }`), where no
 * assignment can stand.
 */
const keywordBeforeEquals = ({ last, group }: Context, entry: Entry) =>
  entry.word === 'others' ? last !== 'start' : group?.close === RBRACE;

/**
 * Whether the keyword is used as a name: assigned to (`method = 1`), before a binary operator
 * (`total + 1`) or a comparison (`name IS INITIAL`), declared (`name TYPE string`), the operand an
 * operator awaits (`x = total.`), alone in a list (`CLEAR: name,`), named by a definition word
 * (`CLASS load`) or in a list of names (`SORT lt BY name`).
 */
export function usedAsName(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  // Where an operator awaits an operand, any keyword is one unless it starts it (VALUE #( )).
  if (context.last === 'operator' && !startsOperand(input, word)) return true;
  if (isAssigned(input, end)) return !keywordBeforeEquals(context, entry);
  const next = skipBlank(input, end);
  const byNext = endsOperand(input.peek(next))
    ? startsItem(context)
    : next > end && nameBefore(input, context, entry, next);
  return byNext || nameAfterOpener(context) || inNameList(input, context, word);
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

/** Whether `word` is the AS of an alias in ABAP SQL: after an operand or the END of a CASE. */
const isSqlAs = ({ last, keyword, first }: Context, word: string) =>
  word === 'as' && (last === 'operand' || keyword?.word === 'end') && SQL_STATEMENTS.has(first);

/** Whether the word is an alias in ABAP SQL, right after its AS. */
export const isSqlAlias = (context: Context) =>
  afterKeyword(context, AS) && SQL_STATEMENTS.has(context.first);

/** Whether the keyword is the next item of an ABAP SQL list, after its comma: `SELECT a, name`. */
const isSqlItem = (input: InputStream, { last, chain, first }: Context, word: Word) =>
  last === 'comma' &&
  !chain &&
  SQL_STATEMENTS.has(first) &&
  input.peek(word.end) !== LPAREN &&
  !startsOperand(input, word);

// Keywords after a keyword that are names unless a second word follows them: `LIKE REF TO x` and
// `BEGIN OF COMMON PART`, but `LIKE ref` and `BEGIN OF common`.
const CONTINUED: ReadonlyMap<string, string> = new Map([
  ['ref', 'to'],
  ['common', 'part'],
]);

/**
 * Whether a keyword right after a keyword is a name: no abaplint statement has it after that
 * keyword (KEYWORD_FOLLOWERS), as in `INTO error.` or `LOOP AT keys INTO`, or none that starts like
 * the open statement (`TYPES BEGIN OF line`, not `SELECTION-SCREEN BEGIN OF LINE`), or its second
 * word does not follow (CONTINUED). A keyword that starts an operand (`VALUE #(`, `lines(`) is one
 * whatever comes before it, except an SQL alias directly after `AS`.
 */
function nameAfterKeyword(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  if (!context.keyword?.followers) return false;
  if (isSqlAlias(context)) return input.peek(end) !== LPAREN;
  if (startsOperand(input, word)) return false;
  if (!followsAsKeyword(context, context.keyword, entry.word)) return input.peek(end) !== LPAREN;
  const second = CONTINUED.get(entry.word);
  return second !== undefined && nextWord(input, end).word !== second;
}

/**
 * Whether a keyword (or a block word that neither opens nor closes here) is a name: by how it is
 * used, or after a keyword it cannot follow. A block word first on a line is not read by the
 * keyword before it (isAddition in blocks.ts): there it rather ends a statement typed without its
 * period.
 */
export const readsAsName = (input: InputStream, context: Context, word: Word) =>
  !startsSources(input, context, word) &&
  (usedAsName(input, context, word) ||
    nameAfterKeyword(input, context, word) ||
    isSqlItem(input, context, word));
