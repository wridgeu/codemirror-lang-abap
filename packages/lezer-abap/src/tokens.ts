import type { Tree, TreeCursor } from '@lezer/common';
import {
  ContextTracker,
  ExternalTokenizer,
  type InputStream,
  type LRParser,
  type Stack,
} from '@lezer/lr';

import {
  AMPERSAND,
  AT_SIGN,
  BACKSLASH,
  BANG,
  COLON,
  COMMA,
  DQUOTE,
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
  QUESTION,
  QUOTE,
  RBRACE,
  RBRACKET,
  RPAREN,
  SEMICOLON,
  SLASH,
  SPACE,
  STAR,
  STATEMENT_LIMIT,
  TILDE,
  argumentEnd,
  commentAt,
  fold,
  isLineSpace,
  isPragmaName,
  isQuote,
  isSpace,
  isStart,
  isWord,
  lineBreakBefore,
  lineEnd,
  operandEndsAt,
  pragmaEnd,
  skipBlank,
} from './chars.ts';
import { KEYWORD_FOLLOWERS } from './followers.ts';
import { BLOCK_TERMS } from './keywords.ts';
import * as terms from './parser.terms.ts';
import {
  CASE_ADDITION,
  CONSTRUCTOR_OPERATOR_SET,
  chainWord,
  codeEnd,
  comparisonInContext,
  inSqlCase,
  isSelectLoop,
  isTypeChar,
  isWithLoop,
  SQL_STATEMENTS,
  statementItems,
  statementWord,
} from './statement.ts';
import {
  CONSTANTS,
  FUNCTIONS,
  KEYWORDS,
  OPERATOR_WORDS,
  SELF,
  SYSTEM_VARIABLES,
  TYPE_POSITION_TYPES,
  TYPES,
} from './words.ts';

// One external tokenizer reads every word, selector, host variable and column-1 `*` comment. It
// works on char codes with an incremental case-folded hash, so a word costs one pass and one Map
// lookup; look ahead stays within the statement, mostly within a few characters.

// Block keywords and their terms: BLOCK_TERMS (keywords.ts), PROCESS and GET.
// `cond` names the look ahead that decides whether the word opens its block (CONDITIONS).
/** Names of the look aheads in CONDITIONS. */
type Cond =
  | 'class'
  | 'interface'
  | 'at'
  | 'catch'
  | 'select'
  | 'with'
  | 'on'
  | 'exec'
  | 'of'
  | 'process'
  | 'get';

const BLOCK_CONDS: Readonly<Record<string, Cond>> = {
  class: 'class',
  interface: 'interface',
  at: 'at',
  catch: 'catch',
  select: 'select',
  with: 'with',
  on: 'on',
  exec: 'exec',
  begin: 'of',
  end: 'of',
};

// Word kinds.
const KEYWORD = 1;
const TYPE = 2;
const WEAK_TYPE = 3;
const CONSTANT = 4;
const SELF_KIND = 5;
const SYSVAR = 6;
const OPERATOR_WORD = 7;
const BLOCK = 8;
const PREFIX_OPERATOR = 9;

/** The words of a whitespace-separated `list`, as a set. */
const wordSet = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/u));

/** The word hash `h` extended by the char code `c`. */
const step = (h: number, c: number) => (Math.imul(h, 31) + c) | 0;

/** Case-folded hash of `word`, the same as the tokenizer computes while reading. */
function hashOf(word: string) {
  let h = 0;
  for (let i = 0; i < word.length; i++) h = step(h, word.charCodeAt(i));
  return h;
}

/** What the tokenizer knows about a word of the tables. */
interface Entry {
  /** The word in lower case, with hyphens. */
  word: string;
  /** KEYWORD, TYPE, ... or 0 for a word with flags only. */
  kind: number;
  /** A built-in function (before `(`). */
  func: boolean;
  /** The block term of a block or event word, else -1. */
  term: number;
  /** The look ahead deciding whether a block word opens its block, or ''. */
  cond: Cond | '';
  /** DATA / FINAL / FIELD-SYMBOL: declares the name in its `( )`. */
  declaration: boolean;
  /** CLASS, METHOD, FORM, ...: the next word is the name it declares or calls. */
  opener: boolean;
  /** PUBLIC / PROTECTED / PRIVATE. */
  section: boolean;
  /** A keyword real code also uses as a name, so a list of names may hold it (`BY name`). */
  name: boolean;
  /**
   * The keywords that can follow this keyword where a name can too (KEYWORD_FOLLOWERS), each with
   * the first words of the statements it is limited to (null: any statement), or null.
   */
  followers: ReadonlyMap<string, readonly string[] | null> | null;
}

const table = new Map<number, Entry | Entry[]>();
// Hashes of hyphenated keywords' leading parts (`move`, `end-of`), so `ls-comp` stops at once.
const hyphenPrefixes = new Set<number>();

function findEntry(word: string): Entry | undefined {
  const bucket = table.get(hashOf(word));
  if (!bucket) return undefined;
  if (!Array.isArray(bucket)) return bucket.word === word ? bucket : undefined;
  return bucket.find((e) => e.word === word);
}

function entryFor(word: string): Entry {
  const h = hashOf(word);
  const existing = table.get(h);
  if (existing) {
    if (Array.isArray(existing)) {
      const found = existing.find((e) => e.word === word);
      if (found) return found;
    } else if (existing.word === word) {
      return existing;
    }
  }
  const entry: Entry = {
    word,
    kind: 0,
    func: false,
    term: -1,
    cond: '',
    declaration: false,
    opener: false,
    section: false,
    name: false,
    followers: null,
  };
  if (!existing) table.set(h, entry);
  else if (Array.isArray(existing)) existing.push(entry);
  else table.set(h, [existing, entry]);
  for (let i = word.indexOf('-'); i > 0; i = word.indexOf('-', i + 1)) {
    hyphenPrefixes.add(hashOf(word.slice(0, i)));
  }
  return entry;
}

/** Gives each word of the list its kind (and term); a word may have one kind only. */
function define(list: readonly string[], props: Partial<Entry>) {
  for (const word of list) {
    const entry = entryFor(word);
    if (entry.kind) throw new Error(`lezer-abap: "${word}" is in two word lists`);
    Object.assign(entry, props);
  }
}

define(KEYWORDS, { kind: KEYWORD });
define(TYPES, { kind: TYPE });
define(TYPE_POSITION_TYPES, { kind: WEAK_TYPE });
define(CONSTANTS, { kind: CONSTANT });
define(SELF, { kind: SELF_KIND });
define(SYSTEM_VARIABLES, { kind: SYSVAR });
// BIT-NOT comes before its operand (`y = BIT-NOT x`), the other operator words after one.
define(['bit-not'], { kind: PREFIX_OPERATOR });
define(
  OPERATOR_WORDS.filter((w) => w !== 'bit-not'),
  { kind: OPERATOR_WORD },
);
for (const [word, term] of BLOCK_TERMS) {
  define([word], { kind: BLOCK, term, cond: BLOCK_CONDS[word] ?? '' });
}
// PROCESS BEFORE OUTPUT / AFTER INPUT / ON ...: the events of dynpro flow logic.
Object.assign(entryFor('process'), { kind: BLOCK, term: terms.FlowEvent, cond: 'process' });
// GET node [LATE | FIELDS ...]: a report event; other GET statements (GET TIME) are keywords.
Object.assign(entryFor('get'), { kind: BLOCK, term: terms.EventKeyword, cond: 'get' });
for (const word of FUNCTIONS) entryFor(word).func = true;
// Keywords that name fields and parameters in real code (abapGit, RAP); only these are looked up
// in lists of names, which keeps the backward walk off the other keywords.
const NAME_KEYWORDS = `
type object data name version id file language package modifier time action value secondary row
number kind key keys count component user text test task state source sort position method class
form function date timestamp timezone code index line column order length offset program read
save create get run handle mode size title level message node parent child root result failed
reported mapped entities entity sign option low high field
`;
for (const word of NAME_KEYWORDS.trim().split(/\s+/u)) {
  const entry = findEntry(word);
  if (entry) entry.name = true;
}
for (const word of ['public', 'protected', 'private']) entryFor(word).section = true;
for (const line of KEYWORD_FOLLOWERS.trim().split(/\n(?! )/u)) {
  const [word, ...words] = line.split(/\s+/u);
  const followers = new Map<string, readonly string[] | null>();
  let statements: readonly string[] | null = null;
  for (const w of words) {
    if (w.startsWith('@')) statements = w.slice(1).split(',');
    else followers.set(w, statements);
  }
  entryFor(word!).followers = followers;
}

for (const word of ['data', 'final', 'field-symbol']) entryFor(word).declaration = true;
// Words whose next word is the name they declare or call, never a keyword (`CLASS load`).
const OPENERS = `
class interface method methods class-methods form perform function module data types constants
statics class-data
`
  .trim()
  .split(/\s+/u);
for (const word of OPENERS) entryFor(word).opener = true;
// Last letters of the openers, a cheap first test for nameAfterOpener.
const OPENER_ENDS = new Set(OPENERS.map((word) => word.charCodeAt(word.length - 1)));

/** A `/namespace/` prefix length at `offset`, or 0. */
function namespaceLength(input: InputStream, offset: number) {
  const i = wordEnd(input, offset + 1);
  return i > offset + 1 && input.peek(i) === SLASH && isStart(input.peek(i + 1))
    ? i + 1 - offset
    : 0;
}

// The word being read: its case-folded char codes in `buf` (`bufLen` long) and its end offset in
// `nameEnd`. Module scratch state rather than return objects, since every word passes here.
const buf = new Int32Array(64);
let bufLen = 0;
let nameEnd = 0;
// Second buffer for the word before the input position, so reading it keeps `buf` intact.
const prevBuf = new Int32Array(64);

/** Reads a name (optional namespace, word chars) at `offset` into `buf` / `nameEnd`; its hash. */
function readName(input: InputStream, offset: number, prefix: number) {
  let i = offset;
  let h = 0;
  bufLen = 0;
  // The caller already checked the namespace. Include both slashes in the hash.
  const end = offset + prefix;
  for (
    let c = offset ? input.peek(offset) : input.next;
    i < end || isWord(c);
    c = input.peek(++i)
  ) {
    c = fold(c);
    h = step(h, c);
    if (bufLen < 64) buf[bufLen++] = c;
  }
  nameEnd = i;
  return h;
}

/** The table entry for the `length` char codes in `codes` from `from` with hash `h`, or undefined. */
function lookup(h: number, length: number, codes: Int32Array = buf, from = 0): Entry | undefined {
  const bucket = table.get(h);
  if (!bucket || length > 64) return undefined;
  if (!Array.isArray(bucket)) {
    return spells(bucket.word, codes, length, from) ? bucket : undefined;
  }
  for (const entry of bucket) if (spells(entry.word, codes, length, from)) return entry;
  return undefined;
}

/** Whether `word` is the `length` char codes in `codes` from `from` (hash collisions differ here). */
function spells(word: string, codes: Int32Array, length: number, from: number) {
  if (word.length !== length) return false;
  for (let i = 0; i < length; i++) if (word.charCodeAt(i) !== codes[from + i]) return false;
  return true;
}

/**
 * Whether the word starting at `start` can only be a name, whatever it spells: an escaped `!name`
 * or a component after a selector (`lo->data`, `zif~final`). The forward reader and every look
 * back at an earlier word share this rule.
 */
function nameOnlyAt(input: InputStream, start: number) {
  const c = input.peek(start - 1);
  if (c === BANG || c === TILDE || c === BACKSLASH) return true;
  if (c === PLUS || c === MINUS) return operandEndsAt(input, start - 2);
  if (c !== GT) return false;
  const before = input.peek(start - 2);
  return before === MINUS || before === EQUALS;
}

/** Whether a component selector starts at `offset` (directly after a name). */
function offsetTargetAt(input: InputStream, offset: number) {
  const c = input.peek(offset);
  if (isWord(c) || isFieldSymbolAt(input, offset)) return true;
  if (c === BANG) return nameStartsAt(input, offset + 1);
  return c === SLASH && isWord(input.peek(offset + 1));
}

function selectorAt(input: InputStream, offset: number) {
  const c = input.peek(offset);
  const next = input.peek(offset + 1);
  if (next === BANG && (c === MINUS || c === TILDE)) {
    return nameStartsAt(input, offset + 2);
  }
  if (c === MINUS) return minusSelects(next);
  if (c === PLUS) return offsetTargetAt(input, offset + 1);
  if (c === EQUALS) {
    // `=>(name)` calls a dynamic method: (lv_class)=>(lv_method).
    const after = input.peek(offset + 2);
    if (next !== GT) return false;
    if (after === BANG) return nameStartsAt(input, offset + 3);
    return isStart(after) || after === SLASH || after === LPAREN;
  }
  return c === TILDE && (isStart(next) || next === SLASH);
}

/**
 * Whether `-` before `next` selects: `->`, a component, or a dynamic one (`-(name)`); arithmetic
 * `-` stands between blanks.
 */
const minusSelects = (next: number) =>
  next === GT || isWord(next) || next === SLASH || next === LPAREN;

/** The lower-case word (with hyphens) after blanks from `offset`, and the offset after it. */
function nextWord(input: InputStream, offset: number, allowEscape = false) {
  let start = skipBlank(input, offset, offset + HEADER_LIMIT);
  if (allowEscape && input.peek(start) === BANG && nameStartsAt(input, start + 1)) start++;
  let word = '';
  let i = start;
  for (
    let c = input.peek(i);
    (isWord(c) || c === MINUS || c === SLASH) && i - start < 64;
    c = input.peek(++i)
  ) {
    word += String.fromCharCode(fold(c));
  }
  return { word, end: i };
}

// Characters before `=` in a compound assignment: `+=`, `-=`, `*=`, `/=`, `?=` (and `&&=`).
const COMPOUND_ASSIGNMENT = new Set([PLUS, MINUS, STAR, SLASH, QUESTION, AMPERSAND]);

/**
 * Whether the word ending at `offset` is assigned to or compared (assignmentAt after blanks,
 * past an offset / length selector), or a table expression `[` follows it directly.
 */
function assignmentFollows(input: InputStream, offset: number) {
  return input.peek(offset) === LBRACKET || assignmentAfter(input, offset);
}

/** Whether the word ending at `offset` is assigned to, also past an offset / length selector. */
function assignmentAfter(input: InputStream, offset: number) {
  const end = skipOffsetLength(input, offset);
  return assignmentAt(input, skipBlank(input, end, end + HEADER_LIMIT));
}

/** The offset after an offset / length selector (`+1(2)`, `+off`, `(*)`) at `offset`. */
function skipOffsetLength(input: InputStream, offset: number) {
  let i = offset;
  if (input.peek(i) === PLUS && isWord(input.peek(i + 1))) i = wordEnd(input, i + 1);
  if (input.peek(i) !== LPAREN) return i;
  const close = input.peek(i + 1) === STAR ? i + 2 : wordEnd(input, i + 1);
  return close > i + 1 && input.peek(close) === RPAREN ? close + 1 : i;
}

/** The end of the word characters from `offset` (at most 64). */
function wordEnd(input: InputStream, offset: number) {
  let i = offset;
  while (isWord(input.peek(i)) && i - offset < 64) i++;
  return i;
}

/**
 * Whether an assignment or comparison starts at `i`: `=` (not `=>` / `==`) or a compound
 * assignment (`+=`, `&&=`, ...).
 */
function assignmentAt(input: InputStream, i: number) {
  let c = input.peek(i);
  if (c === AMPERSAND && input.peek(i + 1) === AMPERSAND) i++;
  if (COMPOUND_ASSIGNMENT.has(c)) c = input.peek(++i);
  const next = input.peek(i + 1);
  return c === EQUALS && next !== GT && next !== EQUALS;
}

// Keywords an operand follows, so a `+` / `-` after them is a sign.
const SIGN_BEFORE = wordSet('then else when to by from in into of return with');
// Keywords a standalone `*` can follow (`SELECT *`, `SELECT SINGLE FOR UPDATE *`, `FIELDS *`).
const STAR_BEFORE = wordSet('select distinct single update fields like type from');

const arithOperatorAt = (c: number, next: number, word: string) =>
  isSpace(next) &&
  ((c === STAR && !STAR_BEFORE.has(word)) ||
    ((c === PLUS || c === MINUS) && !SIGN_BEFORE.has(word)));

/**
 * Whether the binary operator at `i` (after spaces) follows `word`: `+` / `-` / `*` before a
 * space, `>`, `<` (not a field symbol) and `&&` (`total + 1`, `value * 2`, `count > 0`).
 */
function operatorAt(input: InputStream, i: number, word: string) {
  const c = input.peek(i);
  const next = input.peek(i + 1);
  if (arithOperatorAt(c, next, word) || c === GT) return true;
  if (c === LT) return !isWord(next) && next !== SLASH;
  return c === AMPERSAND && next === AMPERSAND;
}

/**
 * Whether the word at the input position is an operand an operator before it awaits, across
 * comments and line breaks: after an operator (`x = total`, `x =⏎ method`, `IF a EQ loop`,
 * `|{ text }|`), as the last token says; with `logical`, also after AND / OR (`a = 1 AND⏎ case =
 * 2`), which join additions too (`COMMIT WORK AND WAIT`), so a statement goes on after them but the
 * word need not be a name.
 */
function awaitsOperand(input: InputStream, stack: Stack, logical = false) {
  if (lastOf(stack) === LAST_OPERATOR) return true;
  return logical && OPERAND_AFTER.has(previousEntry(input)?.word ?? '');
}
// Logical words a statement goes on after; not NOT and IS, which keywords follow (IS NOT INITIAL).
const OPERAND_AFTER = wordSet('and or equiv between');

/** Whether the lower-case `word` is at `i`, as a whole word. */
function wordAt(input: InputStream, i: number, word: string) {
  for (let k = 0; k < word.length; k++) {
    if (fold(input.peek(i + k)) !== word.charCodeAt(k)) return false;
  }
  return !isWord(input.peek(i + word.length));
}

/** Whether the word ending at `end` (next non-blank at `next`) is assigned to. */
function assignedAt(input: InputStream, end: number, next: number) {
  const after = input.peek(end);
  return after === PLUS || after === LPAREN
    ? assignmentAfter(input, end)
    : assignmentAt(input, next);
}

/**
 * Whether a keyword at the input position, ending at `end`, is used as a name: assigned to
 * (`method = 1`), before a binary operator (`total + 1`) or a comparison (`name IS INITIAL`),
 * declared (`name TYPE string`), the last operand (`x = total.`), alone in a list (`CLEAR: name,`),
 * named by a definition word (`CLASS load`) or in a list of names (`SORT lt BY name`). The text
 * after the word is read once and decides which test applies; most keywords need none of them.
 */
function usedAsName(input: InputStream, stack: Stack, entry: Entry, end: number) {
  // Where an operator awaits an operand, any keyword is one unless it starts it (VALUE #( )).
  if (lastOf(stack) === LAST_OPERATOR && !startsOperand(input, entry, end)) return true;
  const i = skipBlank(input, end, end + HEADER_LIMIT);
  if (assignedAt(input, end, i)) return !keywordBeforeEquals(input, stack, entry);
  const c = input.peek(i);
  if (endsOperand(c)) {
    if (awaitsOperand(input, stack) || listItem(input)) return true;
  } else if (i > end && nameBefore(input, stack, i, entry.word)) return true;
  return nameAfterOpener(input, stack) || inNameList(input, entry, i);
}

// The first words of statements that hold a query.
const QUERY_STATEMENTS = wordSet('select with open');

/**
 * Whether FROM, ending at `end`, starts the sources of a query though a column is still missing
 * before it, `SELECT a, FROM t`: a source follows it. After a column called `from` there is a
 * comma, an operator or a keyword.
 */
function startsSources(input: InputStream, entry: Entry, end: number) {
  if (entry.word !== 'from' || !QUERY_STATEMENTS.has(statementWord(input) ?? '')) return false;
  if (previousEntry(input)?.word === 'as') return false;
  const start = skipBlank(input, end, end + HEADER_LIMIT);
  const c = input.peek(start);
  if (c === AT_SIGN || c === LPAREN) return true;
  // `FROM +cte`, not `from + 1`.
  const name = c === PLUS ? start + 1 : start;
  return nameStartsAt(input, name) && operandStartsAt(input, name);
}

const isSqlCommaOperand = (input: InputStream, stack: Stack, entry: Entry, end: number) =>
  lastOf(stack) === LAST_OPEN &&
  precedingChar(input).c === COMMA &&
  !chainWord(input) &&
  SQL_STATEMENTS.has(statementWord(input)) &&
  input.peek(end) !== LPAREN &&
  !startsOperand(input, entry, end);

/**
 * Whether a keyword (or a block word that neither opens nor closes here) is a name: by how it is
 * used, or after a keyword it cannot follow. A block word first on a line is not read by the
 * keyword before it (isAddition): there it rather ends a statement typed without its period.
 */
function readAsName(input: InputStream, stack: Stack, entry: Entry, end: number) {
  if (startsSources(input, entry, end)) return false;
  return (
    usedAsName(input, stack, entry, end) ||
    nameAfterKeyword(input, stack, entry, end) ||
    isSqlCommaOperand(input, stack, entry, end)
  );
}

const isSqlAsKeyword = (input: InputStream, stack: Stack, word: string) =>
  word === 'as' &&
  (lastOf(stack) === LAST_OPERAND ||
    (lastOf(stack) === LAST_KEYWORD && previousEntry(input)?.word === 'end')) &&
  SQL_STATEMENTS.has(statementWord(input));

const isSqlAlias = (input: InputStream, prev: Entry | null | undefined) =>
  prev?.word === 'as' && SQL_STATEMENTS.has(statementWord(input));

/**
 * Whether a keyword right after a keyword is a name: no abaplint statement has it after that
 * keyword (KEYWORD_FOLLOWERS), as in `INTO error.` or `LOOP AT keys INTO`, or none that starts like
 * the open statement (`TYPES BEGIN OF line`, not `SELECTION-SCREEN BEGIN OF LINE`), or its second
 * word does not follow (CONTINUED). A keyword that starts an operand (`VALUE #(`, `lines(`) is one
 * whatever comes before it, except an SQL alias directly after `AS`.
 */
function nameAfterKeyword(input: InputStream, stack: Stack, entry: Entry, end: number) {
  if (lastOf(stack) !== LAST_KEYWORD) return false;
  const prev = previousEntry(input);
  const followers = prev?.followers;
  if (!followers) return false;
  if (isSqlAlias(input, prev)) return input.peek(end) !== LPAREN;
  if (startsOperand(input, entry, end)) return false;
  if (!followsHere(input, followers.get(entry.word))) return input.peek(end) !== LPAREN;
  const second = CONTINUED.get(entry.word);
  return second !== undefined && nextWord(input, end).word !== second;
}

// Keywords after a keyword that are names unless a second word follows them: `LIKE REF TO x` and
// `BEGIN OF COMMON PART`, but `LIKE ref` and `BEGIN OF common`.
const CONTINUED: ReadonlyMap<string, string> = new Map([
  ['ref', 'to'],
  ['common', 'part'],
]);

/** Whether a keyword pair holds in the open statement, by its KEYWORD_FOLLOWERS statements. */
function followsHere(input: InputStream, statements: readonly string[] | null | undefined) {
  if (statements === undefined) return false;
  return statements === null || statements.includes(statementWord(input));
}

// Keywords that start an operand where an operator awaits one, as abaplint's expressions have them
// (scripts/check-words.test.ts), by what must follow them: constructor operators a type and `(`
// (constructorFollows), ALL / ANY / SOME a subquery, GROUP SIZE / INDEX in FOR GROUPS; an ABAP SQL
// CASE expression anything.
const OPERAND_STARTS: ReadonlyMap<string, string> = new Map([
  ...[...CONSTRUCTOR_OPERATOR_SET].map((word): [string, string] => [word, 'type']),
  ['all', '('],
  ['any', '('],
  ['some', '('],
  ['group', 'size index'],
  ['case', ''],
]);

/** Whether the keyword `entry`, ending at `end`, starts an operand (OPERAND_STARTS). */
function startsOperand(input: InputStream, entry: Entry, end: number) {
  const next = OPERAND_STARTS.get(entry.word);
  if (next === 'type') return constructorFollows(input, end);
  if (next === '(') return input.peek(skipBlank(input, end, end + HEADER_LIMIT)) === LPAREN;
  return next === '' || (next !== undefined && next.split(' ').includes(nextWord(input, end).word));
}

/**
 * Whether `#` or a type directly before `(` follows the constructor operator ending at `end`
 * (`VALUE #(`, `NEW zcl_a(`, `CONV /ns/t(`); not `value = 1`, `out = value name = 2`.
 */
function constructorFollows(input: InputStream, end: number) {
  const start = skipBlank(input, end, end + HEADER_LIMIT);
  if (input.peek(start) === HASH) return true;
  let i = start;
  const max = start + HEADER_LIMIT;
  while (i < max && (isWord(input.peek(i)) || isTypeChar(input.peek(i)))) i++;
  return i > start && i < max && input.peek(i) === LPAREN;
}

/**
 * Whether a binary operator word (EQ, CS, MOD, ...) with an operand after it starts at `i`, so
 * the word before it is that operator's operand (`IF value CS 'x'`), not a keyword: the operator
 * word then reads as one too, after the name (operatorWordTerm). One-letter ones (M, O, Z) are
 * left out: they are common names (`TO m`).
 */
function binaryOperatorAt(input: InputStream, i: number, entry: Entry) {
  if (entry.kind !== OPERATOR_WORD) return false;
  const end = i + entry.word.length;
  if (selectorAt(input, end) || input.peek(end) === LPAREN) return false;
  return operandStartsAt(input, skipBlank(input, end, end + HEADER_LIMIT));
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
  if (c === SLASH) return namespaceLength(input, i) > 0;
  return isWord(c);
}

/** operandStartsAt for the word at `i`. */
function wordStartsOperand(input: InputStream, i: number) {
  const entry = entryAt(input, i);
  const kind = entry?.kind;
  if (!entry || (kind !== KEYWORD && kind !== BLOCK && kind !== OPERATOR_WORD)) return true;
  const end = i + entry.word.length;
  if (selectorAt(input, end) || (entry.func && input.peek(end) === LPAREN)) return true;
  if (startsOperand(input, entry, end)) return true;
  return endsOperand(input.peek(skipBlank(input, end, end + HEADER_LIMIT)));
}

/** Whether a list item stands alone before the input position: after `(`, `,` or `:`. */
function listItem(input: InputStream) {
  const { c } = precedingChar(input);
  return c === LPAREN || c === COMMA || c === COLON;
}

// Keywords not in KEYWORD_FOLLOWERS (no name can follow them) that still precede TYPE / LIKE:
// `CASTING TYPE`, `DISPLAY LIKE`, `EXTENSION TYPE`. Keywords in KEYWORD_FOLLOWERS (`CASE TYPE`,
// `NOT LIKE`, `BASE TYPE`, ...) are derived automatically from followers.ts.
const KEYWORDS_BEFORE_TYPE = wordSet('casting display extension');
// Keywords not in KEYWORD_FOLLOWERS that precede IN / IS / BETWEEN: `FOR ALL ENTRIES IN`, `PLACES
// IN`, `ROWS BETWEEN`, `RANGE IN`. Keywords in KEYWORD_FOLLOWERS (`NOT IN`, `EXCEPT IN`,
// `DESTINATION IN`, `VALUE IS`, ...) are derived automatically from followers.ts.
const KEYWORDS_BEFORE_IN = wordSet('entries places rows range');
// Words after IN that make it no comparison: `IN CHARACTER MODE`, `IN UPDATE TASK`, ...
const IN_ADDITIONS = wordSet(
  'character byte text binary legacy group update background program local',
);
// Additions after a method name: `METHODS: create IMPORTING ..., read RETURNING ...`.
const METHOD_ADDITIONS = wordSet(
  'importing exporting changing returning raising exceptions redefinition abstract final for',
);

/**
 * Whether what follows at `i` makes the keyword `word` a name: TYPE / LIKE (`name TYPE string`),
 * IS / IN / BETWEEN (`id IN lt`, not `NOT IN`, `ENTRIES IN`), a binary operator, or a method
 * addition in a chained declaration (`METHODS: create IMPORTING ...`).
 */
function nameBefore(input: InputStream, stack: Stack, i: number, word: string) {
  if (isSqlAsKeyword(input, stack, word)) return false;
  const { c } = precedingChar(input);
  // No statement starts with a name and one of these: `INCLUDE TYPE`, `METHODS in IMPORTING`.
  if (c === PERIOD || c === -1) return false;
  const first = input.peek(i);
  if (!isStart(first)) return operatorAt(input, i, word);
  const next = nextNameKeyword(input, i, first);
  if (next) return nameBeforeWord(input, i, word, next);
  if (!isWord(input.peek(i + 1))) return false;
  const entry = entryAt(input, i);
  if (!entry) return false;
  if (binaryOperatorAt(input, i, entry)) return true;
  // A method name first in a chain item: `METHODS: create IMPORTING ...`.
  return METHOD_ADDITIONS.has(entry.word) && (c === COMMA || c === COLON);
}

/** The keyword at `i` (first char `first`) that nameBeforeWord checks, read without a table lookup. */
function nextNameKeyword(input: InputStream, i: number, first: number) {
  switch (fold(first)) {
    case 0x74:
      return wordAt(input, i, 'type') ? 'type' : undefined;
    case 0x6c:
      return wordAt(input, i, 'like') ? 'like' : undefined;
    case 0x69:
      if (wordAt(input, i, 'is')) return 'is';
      return wordAt(input, i, 'in') ? 'in' : undefined;
    case 0x62:
      return wordAt(input, i, 'between') ? 'between' : undefined;
    default:
      return undefined;
  }
}

const followsAsKeyword = (input: InputStream, word: string, next: string) =>
  followsHere(input, findEntry(word)?.followers?.get(next));

/** Whether `next` (from `nextNameKeyword`) at `i` makes the keyword `word` before it a name (see nameBefore). */
function nameBeforeWord(
  input: InputStream,
  i: number,
  word: string,
  next: 'type' | 'like' | 'is' | 'in' | 'between',
) {
  const end = i + next.length;
  const after = skipBlank(input, end, i + HEADER_LIMIT);
  if (after === end) return false;
  if (next === 'type' || next === 'like') {
    // A chain item starts with the name it declares, whatever its type is called: `id TYPE id,`.
    const { c } = precedingChar(input);
    if (c === COMMA || c === COLON) return true;
    return typeFollows(input, after, next) && !keptBeforeType(input, word, next);
  }
  const second = nextWord(input, end);
  return (
    !KEYWORDS_BEFORE_IN.has(word) &&
    !followsAsKeyword(input, word, next) &&
    // `IMPORTING in TYPE any` declares a parameter `in`.
    !typeKeyword(input, second.word, second.end) &&
    (next !== 'in' || !IN_ADDITIONS.has(second.word))
  );
}

/**
 * Whether a type or a name follows TYPE / LIKE (`word`) at `i`, so they are keywords: a name, a
 * type or a word that goes on a type (`TYPE REF TO`); not `type = 1`, `type CA 'E'`, `KEY type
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

/**
 * Whether the keyword `word` before TYPE / LIKE is one inside a statement: `RAISE EXCEPTION TYPE`,
 * `PROGRAM TYPE` (INSERT REPORT).
 */
function keptBeforeType(input: InputStream, word: string, next: string) {
  if (word === 'exception') {
    const prev = previousEntry(input)?.word;
    return prev === 'raise' || prev === 'resumable';
  }
  return KEYWORDS_BEFORE_TYPE.has(word) || followsAsKeyword(input, word, next);
}

/** The table entry of the word (with hyphens) that starts at `i`: undefined for a name. */
function entryAt(input: InputStream, i: number) {
  let h = 0;
  let length = 0;
  for (let c = input.peek(i + length); isWord(c) || c === MINUS; c = input.peek(i + length)) {
    c = fold(c);
    h = step(h, c);
    prevBuf[length++] = c;
    if (length === 64) return undefined;
  }
  return lookup(h, length, prevBuf);
}

// Keywords after which the next keyword is a name, with the keywords that stay keywords there:
// lists of names (`SORT lt BY name`, `WITH KEY type`, `SELECT id object FROM`) and RAP and
// parameter names (`IMPORTING keys FOR`, `FAILED failed`, `CALL TRANSFORMATION id`).
const NAME_AFTER: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    by: 'database primary grouping case cast',
    key: '',
    components: '',
    comparing: 'all',
    fields: 'of case cast',
    select: 'single distinct from for case cast',
    single: 'distinct from for case cast',
    distinct: 'from case cast',
    importing: 'value reference request',
    failed: 'reported mapped',
    reported: 'failed mapped',
    mapped: 'failed reported',
    result: 'xml failed reported mapped',
    transformation: '',
  }).map(([word, keep]) => [word, wordSet(keep)]),
);
// The ones whose names make a list (`BY path name version`); the others name one word. ABAP SQL
// lists separate the names with commas (`SELECT a, name FROM`), chained statements their items.
const LIST_HEADS = wordSet('by key components comparing fields select single distinct');
const COMMA_HEADS = wordSet('by fields select single distinct');
// Keywords that follow a list of names: `BY name DESCENDING`, `KEY id WITH ...`, `name FROM`.
const AFTER_NAMES = wordSet(`
  ascending descending as nulls into up offset appending bypassing connection union intersect
  except having order group rows places in respecting assigning reference without where from with
  initial alias components using transporting index binary casting step to for and or not is
  default empty unique non-unique sorted hashed client
`);

/**
 * Whether the keyword `word` at the input position follows a word that names it (NAME_AFTER),
 * directly or after other names of a list (`SORT lt BY path name`, `SELECT id object FROM`); what
 * follows the word starts at `next`.
 */
function inNameList(input: InputStream, entry: Entry, next: number) {
  const word = entry.word;
  return (
    entry.name &&
    !AFTER_NAMES.has(word) &&
    // `key TYPE string` declares; `WITH KEY type name` lists names.
    !((word === 'type' || word === 'like') && typeFollows(input, next, word)) &&
    walkToHead(input, word)
  );
}

/** Offset of the last character at or before `i` outside blanks and comments. */
const codeBefore = (input: InputStream, i: number) => precedingChar(input, i).at;

/** Follow names back to their list head, skipping comments even when they end in punctuation. */
function walkToHead(input: InputStream, word: string) {
  let i = -1;
  let list: 'spaced' | 'comma' = 'spaced';
  for (let n = 0; n < 8; n++) {
    i = codeBefore(input, i);
    if (input.peek(i) === COMMA) {
      list = 'comma';
      i = codeBefore(input, i - 1);
    }
    const entry = entryEndingAt(input, i);
    if (entry === null) return false;
    // A keyword that names fields is one more name of the list (`BY vepname version function`).
    if (entry && !(entry.name && !NAME_AFTER.has(entry.word))) {
      return nameHead(input, entry.word, word, n === 0 ? 'direct' : list);
    }
    i = entryStart - 1;
  }
  return false;
}

/**
 * Whether `head`, a word before `word`, makes it a name: `direct`ly before it, or before other
 * names of a list, separated by commas (SQL lists only) or spaces.
 */
function nameHead(
  input: InputStream,
  head: string,
  word: string,
  list: 'direct' | 'comma' | 'spaced',
) {
  const keep = NAME_AFTER.get(head);
  if (!keep || keep.has(word)) return false;
  if (list !== 'direct' && !(list === 'comma' ? COMMA_HEADS : LIST_HEADS).has(head)) return false;
  // SELECT starts a statement or a subquery, unlike a method named `select`.
  if (head !== 'select') return true;
  const { c } = precedingChar(input, entryStart - 1);
  return c === PERIOD || c === LPAREN || c === -1;
}

/**
 * Whether a keyword before `=` stays a keyword: `EXCEPTIONS ... OTHERS = 2` (not `others = 1.`), and the format options
 * directly in a template's `{ }` (`{ lv DATE = ISO WIDTH = 10 }`), where no assignment can stand.
 */
function keywordBeforeEquals(input: InputStream, stack: Stack, entry: Entry) {
  if (entry.word === 'others') {
    const prev = precedingChar(input).c;
    return prev !== PERIOD && prev !== -1;
  }
  return stack.canShift(terms.InterpolationEnd);
}

/** Whether `c` ends the operand before it: `.`, `,`, `)` or `]`. */
const endsOperand = (c: number) => c === PERIOD || c === COMMA || c === RPAREN || c === RBRACKET;

/** The word before the word entryEndingAt last read (past blanks and comments), or undefined. */
function wordBeforeEntry(input: InputStream) {
  return entryEndingAt(input, codeBefore(input, entryStart - 1))?.word;
}

/** Whether OF / TO (`prev`) introduces a type: TABLE OF, RANGE OF, TYPE/LIKE/OF REF TO. */
function compoundTypePosition(input: InputStream, prev: string) {
  if (prev !== 'of' && prev !== 'to') return false;
  const before = wordBeforeEntry(input);
  if (prev === 'of') return before === 'table' || before === 'range';
  if (before !== 'ref') return false;
  // TYPE REF TO i, TABLE OF REF TO i; not MOVE ref TO i.
  const head = wordBeforeEntry(input);
  return head === 'type' || head === 'like' || head === 'of';
}

/**
 * Whether a type name ending at `end` is in type position: TYPE i, LIKE, TABLE OF, RANGE OF, REF
 * TO, a constructor operator's type before `(` (CONV i( y ); in AT NEW x, x is a name), or AS
 * directly before `)` (CAST( a AS i )); other AS name aliases (`AS b`).
 */
function typePosition(input: InputStream, stack: Stack, end: number) {
  if (lastOf(stack) !== LAST_KEYWORD) return false;
  const prev = previousEntry(input)?.word;
  if (!prev) return false;
  if (prev === 'type' || prev === 'like') return true;
  if (input.peek(end) === LPAREN && CONSTRUCTOR_OPERATOR_SET.has(prev)) return true;
  if (prev === 'as')
    return (
      input.peek(end) === LPAREN || input.peek(skipBlank(input, end, end + HEADER_LIMIT)) === RPAREN
    );
  return compoundTypePosition(input, prev);
}

// Start offset of the word entryEndingAt last read.
let entryStart = 0;

/**
 * The table entry of the word (with hyphens) whose last character is at `end`: undefined for a
 * name, null when no word ends there. Sets entryStart.
 */
function entryEndingAt(input: InputStream, end: number) {
  if (!isWord(input.peek(end))) return null;
  // One pass backwards: the hash adds each char times 31 to the power of the chars after it (the
  // same value `step` computes forwards), and the chars fill prevBuf from its end.
  let h = 0;
  let power = 1;
  let length = 0;
  let start = end;
  for (let c = input.peek(start); isWord(c) || c === MINUS; c = input.peek(--start)) {
    c = fold(c);
    h = (h + Math.imul(c, power)) | 0;
    power = Math.imul(power, 31);
    if (length < 64) prevBuf[63 - length] = c;
    length++;
  }
  // Skip the entire /namespace/name when looking back through an operand list.
  if (input.peek(start) === SLASH && isStart(input.peek(start + 1))) {
    let slash = start - 1;
    while (isWord(input.peek(slash))) slash--;
    if (slash < start - 1 && input.peek(slash) === SLASH) {
      entryStart = slash;
      return;
    }
  }
  entryStart = start + 1;
  if (nameOnlyAt(input, entryStart)) return;
  return lookup(h, length, prevBuf, 64 - length);
}

/** The table entry of the word before the input position, past blanks and comments (entryEndingAt). */
function previousEntry(input: InputStream) {
  return entryEndingAt(input, precedingChar(input).at);
}

/**
 * Whether the word at the input position is the name a definition word declares (`CLASS load`),
 * or a module a flow logic statement calls (`FIELD a MODULE check`).
 */
function nameAfterOpener(input: InputStream, stack: Stack) {
  if (lastOf(stack) !== LAST_KEYWORD || !isSpace(input.peek(-1))) return false;
  const { at } = precedingChar(input);
  // Most words follow no opener: test the last letter before looking the word up.
  if (!OPENER_ENDS.has(fold(input.peek(at)))) return false;
  const opener = entryEndingAt(input, at);
  if (opener?.opener !== true) return false;
  return openerStarts(input, entryStart) || (opener.word === 'module' && inFlowLogic(stack));
}

/** Whether the parse is inside dynpro flow logic (PROCESS BEFORE OUTPUT, ...). */
function inFlowLogic(stack: Stack) {
  return (contextOf(stack).mask & IN_FLOW_LOGIC) !== 0;
}

/** What precedingChar found before the position `pos`. */
interface Preceding {
  pos: number;
  c: number;
  at: number;
  crossedLine: boolean;
}

// The last answer per input stream: error recovery reads the word at one position once for every
// stack it tries (dozens of times for a stray ENDIF), and the text before it stays the same.
const precedingMemo = new WeakMap<InputStream, Preceding>();

/**
 * Whether the opener starting at `start` starts its statement or follows CALL / CREATE (`CALL
 * METHOD x`), so it is a keyword: `DATA method TYPE string` and `TYPE REF TO data` use it as a
 * name.
 */
function openerStarts(input: InputStream, start: number) {
  const { c, at } = precedingChar(input, start - 1);
  if (c === PERIOD || c === -1) return true;
  const word = entryEndingAt(input, at)?.word;
  return word === 'call' || word === 'create';
}

/**
 * The last character before the input position (or at and before `from`) outside blanks and
 * comments (-1 at the start of the input), its offset `at`, and whether a line break came between.
 * No line bound: a run of comment lines is crossed only for the words right after it.
 */
function precedingChar(input: InputStream, from = -1): Omit<Preceding, 'pos'> {
  if (from !== -1) {
    return scanPreceding(input, from, { pos: -1, c: -1, at: -1, crossedLine: false });
  }
  let memo = precedingMemo.get(input);
  if (!memo) {
    memo = { pos: -1, c: -1, at: -1, crossedLine: false };
    precedingMemo.set(input, memo);
  }
  // Stryker disable next-line ConditionalExpression: a memo, a new scan finds the same.
  if (memo.pos !== input.pos) {
    memo.pos = input.pos;
    scanPreceding(input, from, memo);
  }
  return memo;
}

/** Reads what precedingChar answers, back from `from`, into `out`. */
function scanPreceding(input: InputStream, from: number, out: Preceding) {
  let i = from;
  let crossedLine = false;
  // Ends: every pass moves `i` back, and the input start reads as -1, not a line break.
  for (;;) {
    while (isLineSpace(input.peek(i))) i--;
    const c = input.peek(i);
    if (c !== NEWLINE) {
      out.c = c;
      out.at = i;
      out.crossedLine = crossedLine;
      return out;
    }
    crossedLine = true;
    // Previous line: its last character outside a comment, read as statements read it.
    i = codeEnd(input, lineBreakBefore(input, i, -input.pos - 1) + 1, i) - 1;
  }
}

/** The open blocks at `stack` (blockContext). */
const contextOf = (stack: Stack) => stack.context as BlockContext;

/**
 * Whether the parser is in a macro body or native SQL, where block keywords are plain words. No
 * block opens inside one, so its DEFINE / EXEC is the innermost open block (blockContext): only
 * then is the parser asked, which costs a simulated parse for each closing keyword.
 */
function opaque(stack: Stack) {
  const opener = contextOf(stack).opener;
  if (opener === terms.DEFINE) return stack.canShift(terms.END_OF_DEFINITION);
  // Stryker disable next-line ConditionalExpression: asking the parser anyway finds the same.
  return opener === terms.EXEC && stack.canShift(terms.ENDEXEC);
}

// Term-indexed lookup tables, sized to hold every exported parser term.
const TERM_TABLE_SIZE = Math.max(...Object.values(terms)) + 1;

// Openers whose block decides how a word inside reads, however deep: the context's mask.
const IN_METHOD = 1;
const IN_PROCEDURE = 2;
const IN_CASE = 4;
const IN_IF = 8;
const IN_TRY = 16;
const IN_FLOW_LOGIC = 32;
const MASK_OF = new Uint8Array(TERM_TABLE_SIZE);
MASK_OF[terms.METHOD] = IN_METHOD | IN_PROCEDURE;
MASK_OF[terms.AmdpMethod] = IN_METHOD | IN_PROCEDURE;
MASK_OF[terms.FORM] = IN_PROCEDURE;
MASK_OF[terms.FUNCTION] = IN_PROCEDURE;
MASK_OF[terms.MODULE] = IN_PROCEDURE;
MASK_OF[terms.CASE] = IN_CASE;
MASK_OF[terms.IF] = IN_IF;
MASK_OF[terms.ON] = IN_IF;
MASK_OF[terms.TRY] = IN_TRY;
MASK_OF[terms.FlowEvent] = IN_FLOW_LOGIC;

// Block words.

/** A look ahead deciding whether the block word at `end` opens its block: its term, or -1. */
type Condition = (input: InputStream, stack: Stack, term: number, end: number) => number;

/** Look aheads deciding whether a block word at `end` opens its block: its term, or -1. */
const CONDITIONS: Readonly<Record<Cond, Condition>> = {
  of: (input: InputStream, _stack: Stack, term: number, end: number) =>
    nextWord(input, end).word === 'of' ? term : -1,
  class(input: InputStream, _stack: Stack, term: number, end: number) {
    const kind = nextWord(input, nextWord(input, end, true).end);
    if (kind.word === 'implementation') return term;
    if (kind.word !== 'definition') return -1;
    const extra = nextWord(input, kind.end).word;
    return extra === 'deferred' || extra === 'load' || extra === 'local' ? -1 : term;
  },
  interface(input: InputStream, _stack: Stack, term: number, end: number) {
    const name = nextWord(input, end, true);
    if (!name.word) return -1;
    const extra = nextWord(input, name.end).word;
    return extra === 'deferred' || extra === 'load' ? -1 : term;
  },
  at(input: InputStream, stack: Stack, term: number, end: number) {
    const next = nextWord(input, end).word;
    if (
      next === 'selection-screen' ||
      next === 'line-selection' ||
      next === 'user-command' ||
      /^pf\d\d?$/u.test(next)
    ) {
      return terms.EventKeyword;
    }
    return contextOf(stack).loop === 'loop' ? term : -1;
  },
  catch: (input: InputStream, _stack: Stack, term: number, end: number) =>
    nextWord(input, end).word === 'system-exceptions' ? terms.CATCH_SYSTEM_EXCEPTIONS : term,
  on: (input: InputStream, _stack: Stack, term: number, end: number) =>
    nextWord(input, end).word === 'change' ? term : -1,
  exec: (input: InputStream, _stack: Stack, term: number, end: number) =>
    nextWord(input, end).word === 'sql' ? term : -1,
  process(input: InputStream, _stack: Stack, term: number, end: number) {
    const next = nextWord(input, end).word;
    return next === 'before' || next === 'after' || next === 'on' ? term : -1;
  },
  get: (input: InputStream, stack: Stack, term: number, end: number) =>
    stack.canShift(term) && isGetEvent(statementItems(input, end)) ? term : -1,
  select: (input: InputStream, _stack: Stack, term: number, end: number) =>
    isSelectLoop(statementItems(input, end)) ? term : -1,
  with: (input: InputStream, _stack: Stack, term: number, end: number) =>
    input.peek(skipBlank(input, end, end + HEADER_LIMIT)) === PLUS &&
    isWithLoop(statementItems(input, end))
      ? term
      : -1,
};

/** Whether the items after GET make the report event `GET node [LATE] [FIELDS ...]`. */
function isGetEvent(items: ReturnType<typeof statementItems>) {
  if (items.truncated) return false;
  const node = items[0];
  if (!node || !/^[a-z_/][\w/]*$/u.test(node) || findEntry(node)) {
    return false;
  }
  const rest = items[1] === 'late' ? 2 : 1;
  return items.length === rest || items[rest] === 'fields';
}

/** The block term the word at the input position stands for, or -1 for a plain word. */
function blockTerm(input: InputStream, stack: Stack, entry: Entry, end: number) {
  // `method = 'GET'.`, `at = 1.`, `catch = 1.` assign to a variable named like a block word.
  if (assignmentFollows(input, end)) return -1;
  const term = entry.cond
    ? CONDITIONS[entry.cond](input, stack, entry.term, end)
    : plainBlockTerm(input, entry, end);
  const context = contextOf(stack);
  if (term >= 0 && NODE_OF[term] && context.depth >= MAX_BLOCK_DEPTH) return -1;
  return term >= 0 && misplaced(context, term) ? -1 : term;
}

/** The block term of a block word without a look ahead in CONDITIONS, or -1. */
function plainBlockTerm(input: InputStream, entry: Entry, end: number) {
  const term = entry.term;
  if (term === terms.ENDEXEC) {
    // `:endexec` is a native SQL host variable; `endexec.col` / `endexec."ID"` is a qualified name.
    if (input.peek(-1) === COLON || !closesHere(input, end, true, atLineStart(input))) return -1;
    return term;
  }
  if (term === terms.METHOD) return byDatabase(input, end) ? terms.AmdpMethod : term;
  // FORM ... DEFINITION declares a subroutine.
  if (term === terms.FORM)
    return nextWord(input, nextWord(input, end, true).end).word === 'definition' ? -1 : term;
  return term;
}

// Branches start only inside their block: elsewhere (`CAS y.` mistyped) WHEN is a plain word.
const BRANCH_NEEDS: ReadonlyMap<number, number> = new Map([
  [terms.WHEN, IN_CASE],
  [terms.ELSEIF, IN_IF],
  [terms.ELSE, IN_IF],
  [terms.CATCH, IN_TRY],
  [terms.CLEANUP, IN_TRY],
]);
const CLASS_PARTS: ReadonlySet<number> = new Set([
  terms.CLASS,
  terms.INTERFACE,
  terms.SectionKeyword,
]);
const CONTROL_OPENERS: ReadonlySet<number> = new Set([
  terms.IF,
  terms.CASE,
  terms.LOOP,
  terms.DO,
  terms.WHILE,
  terms.TRY,
  terms.SELECT,
  terms.WITH,
  terms.CATCH_SYSTEM_EXCEPTIONS,
  terms.PROVIDE,
  terms.ON,
  terms.CHAIN,
  terms.TEST_SEAM,
  terms.TEST_INJECTION,
]);

/**
 * Whether the block term is out of place in `context` and its word a plain one: a branch outside
 * its block, a control block directly in a class or interface (it would end the class), or MODULE
 * in dynpro flow logic, where it calls a module.
 */
function misplaced(context: BlockContext, term: number) {
  const mask = context.mask;
  const needs = BRANCH_NEEDS.get(term);
  if (needs !== undefined) return (mask & needs) === 0;
  if (term === terms.MODULE) return (mask & IN_FLOW_LOGIC) !== 0;
  return CONTROL_OPENERS.has(term) && CLASS_PARTS.has(context.opener);
}

/** The offset after the method name (`meth` or `intf~meth`) following `METHOD` at `end`, or -1. */
function methodNameEnd(input: InputStream, end: number) {
  let name = nextWord(input, end, true);
  if (input.peek(name.end) === TILDE) name = nextWord(input, name.end + 1, true);
  return name.word ? name.end : -1;
}

/**
 * Whether BY DATABASE follows the name (`intf~meth` too) in the METHOD header from `end`: an AMDP
 * method, with an SQLScript body. Reads only those words: a header without its period would
 * otherwise scan on into the methods after it.
 */
function byDatabase(input: InputStream, end: number) {
  const after = methodNameEnd(input, end);
  if (after < 0) return false;
  const by = nextWord(input, after);
  return by.word === 'by' && nextWord(input, by.end).word === 'database';
}

/** Whether a period follows the offset `end` after blanks. */
const periodAfter = (input: InputStream, end: number) =>
  input.peek(skipBlank(input, end, end + HEADER_LIMIT)) === PERIOD;

/** Whether the text after a closing `"` at `close` (within `max`) fits a SQL identifier vs an ABAP comment. */
function followsSqlQuoted(
  input: InputStream,
  close: number,
  max: number,
  atStart: boolean,
): boolean {
  const next = close + 1 < max ? input.peek(close + 1) : -1;
  if (isWord(next) || next === BANG) return false;
  if (!atStart) return true;
  let i = close + 1;
  while (i < max && isLineSpace(input.peek(i))) i++;
  const after = i < max ? input.peek(i) : -1;
  return after !== NEWLINE && after !== -1;
}

/** Offset of the closing `"` of a SQL quoted identifier starting at `pos` within `max`, or -1. */
function findSqlQuoteClose(input: InputStream, pos: number, max: number): number {
  for (let i = pos + 1; i < max; i++) {
    const c = input.peek(i);
    if (c === NEWLINE || c === -1) return -1;
    if (c !== DQUOTE) continue;
    if (i + 1 < max && input.peek(i + 1) === DQUOTE) {
      i++;
      continue;
    }
    return i === pos + 1 ? -1 : i;
  }
  return -1;
}

/**
 * Whether `"` at `pos` opens a SQL double-quoted identifier (`"COL"` or `"Order ID"` within
 * `limit`), distinguishing qualified SQL columns from ABAP trailing comments (`ENDEXEC."done"`,
 * `ENDEXEC." done "ok"`).
 */
function isSqlQuotedIdentifier(
  input: InputStream,
  pos: number,
  limit = pos + HEADER_LIMIT,
  atStart = false,
) {
  const max = Math.min(pos + HEADER_LIMIT, limit);
  if (pos + 1 >= max || isLineSpace(input.peek(pos + 1))) return false;
  const close = findSqlQuoteClose(input, pos, max);
  return close >= 0 && followsSqlQuoted(input, close, max, atStart);
}

/** Skips blanks and pragmas from `end` up to `limit`, returning the offset of the next character. */
function skipPragmas(input: InputStream, end: number, limit: number): number {
  let i = skipBlank(input, end, end + HEADER_LIMIT);
  while (i < limit) {
    const after = pragmaEnd(input, i, limit);
    if (after === i) break;
    i = skipBlank(input, after, Math.min(after + HEADER_LIMIT, limit));
  }
  return i;
}

/**
 * Whether ENDMETHOD / ENDCLASS / METHOD name / ENDEXEC ending at `end` is a statement: its period
 * follows, also after pragmas (`ENDMETHOD ##NEEDED[x].`) and comments (`skipBlank` skips them).
 * Total look ahead is capped at STATEMENT_LIMIT.
 */
const closesHere = (input: InputStream, end: number, sqlQuoted = true, atStart = false) => {
  const limit = end + STATEMENT_LIMIT;
  const i = skipPragmas(input, end, limit);
  if (i >= limit || input.peek(i) !== PERIOD) return false;
  if (i + 1 >= limit) return true;
  const after = input.peek(i + 1);
  if (isWord(after) || after === STAR) return false;
  return !sqlQuoted || after !== DQUOTE || !isSqlQuotedIdentifier(input, i + 1, limit, atStart);
};

/**
 * What ends an AMDP method's SQLScript body first on a line, by its first word: `ENDMETHOD.` /
 * `ENDCLASS.`, or (when the ENDMETHOD is missing) `METHOD name.` / `METHOD name BY` / `CLASS name
 * DEFINITION|IMPLEMENTATION`, not an SQLScript column or alias named like them (`method,`).
 */
const SQL_SCRIPT_ENDS: ReadonlyMap<
  string,
  (input: InputStream, end: number, inStatement: boolean) => boolean
> = new Map([
  ['endmethod', (input, end, inStatement) => closesHere(input, end, inStatement)],
  ['endclass', (input, end, inStatement) => closesHere(input, end, inStatement)],
  [
    'method',
    (input, end, inStatement) => {
      const after = methodNameEnd(input, end);
      return (
        after >= 0 &&
        (closesHere(input, after, inStatement) || nextWord(input, after).word === 'by')
      );
    },
  ],
  [
    'class',
    (input, end) => {
      const name = nextWord(input, end, true);
      const kind = nextWord(input, name.end).word;
      return name.word !== '' && (kind === 'definition' || kind === 'implementation');
    },
  ],
]);

/** Whether the line from `i` ends an AMDP method's SQLScript body (SQL_SCRIPT_ENDS). */
function endsSqlScript(input: InputStream, i: number, inStatement: boolean) {
  // A quoted SQLScript name (`"SCHEMA"."T"`) starts no ABAP word: nextWord would skip it as a comment.
  if (!isStart(input.peek(i))) return false;
  const { word, end } = nextWord(input, i);
  return SQL_SCRIPT_ENDS.get(word)?.(input, end, inStatement) === true;
}

type SqlLexMode = 'code' | 'blockComment' | 'singleQuote' | 'doubleQuote';

interface SqlScanState {
  mode: SqlLexMode;
  inStatement: boolean;
}

/** Advances one step inside an SQLScript block comment or quoted string. */
function stepSqlEnclosed(input: InputStream, i: number, c: number, state: SqlScanState): number {
  if (state.mode === 'blockComment') {
    if (c === STAR && input.peek(i + 1) === SLASH) {
      state.mode = 'code';
      return i + 2;
    }
    return i + 1;
  }
  const delim = state.mode === 'singleQuote' ? QUOTE : DQUOTE;
  if (c !== delim) return i + 1;
  if (input.peek(i + 1) === delim) return i + 2;
  state.mode = 'code';
  return i + 1;
}

/** Updates `state` for a non-comment SQLScript character `c`. */
function stepSqlChar(c: number, state: SqlScanState): void {
  if (c === QUOTE || c === DQUOTE) {
    state.mode = c === QUOTE ? 'singleQuote' : 'doubleQuote';
    state.inStatement = true;
  } else if (c === SEMICOLON) {
    state.inStatement = false;
  } else if (!isLineSpace(c)) {
    state.inStatement = true;
  }
}

/** Advances one step in an SQLScript line, updating `state` and returning the next offset. */
function stepSqlScript(input: InputStream, i: number, c: number, state: SqlScanState): number {
  if (state.mode !== 'code') return stepSqlEnclosed(input, i, c, state);
  if (c === MINUS && input.peek(i + 1) === MINUS) {
    return lineEnd(input, i + 2, Number.MAX_SAFE_INTEGER);
  }
  if (c === SLASH && input.peek(i + 1) === STAR) {
    state.mode = 'blockComment';
    return i + 2;
  }
  stepSqlChar(c, state);
  return i + 1;
}

/** Scans one SQLScript line from `i` to its line end or EOF, updating `state`. */
function scanSqlLine(input: InputStream, i: number, state: SqlScanState): number {
  let pos = i;
  for (;;) {
    const c = input.peek(pos);
    if (c === NEWLINE || c === -1) return pos;
    pos = stepSqlScript(input, pos, c, state);
  }
}

/** Whether only horizontal space precedes the current input position on its line. */
function atLineStart(input: InputStream) {
  let i = -1;
  while (isLineSpace(input.peek(i))) i--;
  const c = input.peek(i);
  return c === NEWLINE || c === -1;
}

/** Whether `input` stands at a trailing ABAP `"` comment on the AMDP METHOD header line. */
const isHeaderComment = (input: InputStream) => input.peek(0) === DQUOTE && !atLineStart(input);

/**
 * The SQLScript body of an AMDP method as one token, up to the line that starts with ENDMETHOD (or,
 * when that is missing, the next METHOD or class) outside SQLScript comments and quotes. False when
 * the body is empty.
 */
function readSqlScript(input: InputStream) {
  if (isHeaderComment(input)) return false;
  let line = 0;
  const state: SqlScanState = { mode: 'code', inStatement: false };
  for (;;) {
    let i = line;
    while (isLineSpace(input.peek(i))) i++;
    if (input.peek(i) === -1) break;
    if (state.mode === 'code' && endsSqlScript(input, i, state.inStatement)) break;
    i = scanSqlLine(input, i, state);
    if (input.peek(i) === -1) {
      line = i;
      break;
    }
    line = i + 1;
  }
  if (line === 0) return false;
  input.acceptToken(terms.SqlScript, line);
  return true;
}

/** Reads a native SQL `--` line comment or `/* ... *\/` block comment inside `ExecSqlBlock`. */
function readSqlComment(input: InputStream, ch: number): boolean {
  if (ch === MINUS && input.peek(1) === MINUS) {
    input.acceptToken(terms.SqlComment, lineEnd(input, 2, Number.MAX_SAFE_INTEGER));
    return true;
  }
  if (ch !== SLASH || input.peek(1) !== STAR) return false;
  let i = 2;
  for (;;) {
    const c = input.peek(i);
    if (c === -1) {
      input.acceptToken(terms.SqlComment, i);
      return true;
    }
    if (c === STAR && input.peek(i + 1) === SLASH) {
      input.acceptToken(terms.SqlComment, i + 2);
      return true;
    }
    i++;
  }
}

/** Whether the parser can use a block term the word stands for, tested before any look ahead. */
function fits(stack: Stack, entry: Entry) {
  if (stack.canShift(entry.term)) return true;
  if (entry.cond === 'at') return stack.canShift(terms.EventKeyword);
  return entry.cond === 'catch' && stack.canShift(terms.CATCH_SYSTEM_EXCEPTIONS);
}

/**
 * Token for a block or event word: its term where it fits, a zero-length structBreak /
 * implicitPeriod that ends a half-typed structure or statement before it, or -1 (plain word).
 */
function blockToken(input: InputStream, stack: Stack, entry: Entry, end: number) {
  // Block keywords count where the parser can use them. Mid-statement they are plain words
  // (`LOOP AT`, `CALL METHOD`, `IGNORING CASE`, `WITH KEY`); BEGIN / END only before OF.
  if (fits(stack, entry)) {
    const term = blockTerm(input, stack, entry, end);
    // Only enhancements outside methods can contain method implementations.
    if (entry.term === terms.METHOD && term >= 0 && endsBlocks(stack, term)) {
      return terms.blockEnd;
    }
    if (term < 0 || stack.canShift(term)) return term;
  }
  return entry.cond === 'of' ? -1 : breakBefore(input, stack, entry, end);
}

/**
 * For a block word that cannot continue the parse: a structBreak / implicitPeriod ending the
 * half-typed structure or statement before it, its term at a statement start, or -1.
 */
function breakBefore(input: InputStream, stack: Stack, entry: Entry, end: number) {
  const { c, crossedLine } = precedingChar(input);
  const statementStart = atStatementStart(stack, entry, c, crossedLine);
  // A block word first on its line (statement start, or after a line without its period) that
  // cannot continue the open statement or structure ends them, unless the line ends a chain item
  // (`if TYPE i,`), it is a macro body or it goes on an expression (staysInLine).
  if (!statementStart && (!crossedLine || entry.cond)) return -1;
  if (
    continuesStatement(input, stack, c, end) ||
    (!statementStart && isAddition(input, stack, entry, end))
  ) {
    return -1;
  }
  const term = blockTerm(input, stack, entry, end);
  if (term < 0 || (!statementStart && staysInLine(input, stack, term, end))) return -1;
  return endingToken(stack, term, statementStart);
}

/**
 * Whether a block word starts a statement: after a period, at the start of the text, or after a
 * line an implicitPeriod ended (`y = 2⏎ METHOD b.`). No statement is open then, and the parser
 * stands between statements of a block body or before a block word that may start there.
 */
function atStatementStart(stack: Stack, entry: Entry, c: number, crossedLine: boolean) {
  return c === PERIOD || c === -1 || (crossedLine && afterImplicitPeriod(stack, entry));
}

/** Whether an implicitPeriod ended the line before: see atStatementStart. */
function afterImplicitPeriod(stack: Stack, entry: Entry) {
  if (stack.canShift(terms.implicitPeriod) || stack.canShift(terms.structBreak)) return false;
  return stack.canShift(terms.blockEnd) || stack.canShift(entry.term);
}

/**
 * Whether an opening block word ends its line without a period, after a line without one: a name
 * in a list (`EXCEPTIONS⏎ error⏎ loop⏎ OTHERS.`), not the start of a block.
 */
function aloneOnLine(input: InputStream, entry: Entry, end: number) {
  if (!NODE_OF[entry.term]) return false;
  let i = end;
  while (isLineSpace(input.peek(i))) i++;
  const c = input.peek(i);
  return c === NEWLINE || c === DQUOTE || c === -1;
}

// Where a block word goes on a statement, as abaplint's statements spell them (scripts/check-blocks
// derives the pairs from them and fails on one missing here). By the word before it: `CALL⏎ METHOD`,
// `RECEIVE RESULTS FROM⏎ FUNCTION`, `BY KERNEL⏎ MODULE`, `UPPER⏎ CASE`. SQL CASE / WHEN / ELSE
// are left to inSqlCase, and MODULE in flow logic to misplaced.
export const TAKEN_AFTER: ReadonlyMap<string, ReadonlySet<string | undefined>> = new Map([
  ['method', wordSet('call')],
  ['function', wordSet('call from for table scalar database print-control selection-screen')],
  ['module', wordSet('kernel')],
  ['case', CASE_ADDITION],
]);
// By the word after it, where a name or operand comes before: `PERFORM x⏎ IF FOUND`, `ASSIGN a TO
// <fs>⏎ ELSE UNASSIGN`, `SCAN ... ENHANCEMENT OPTIONS INTO`.
export const TAKEN_BEFORE: ReadonlyMap<string, string> = new Map([
  ['if', 'found'],
  ['else', 'unassign'],
  ['enhancement', 'options'],
]);

/**
 * Whether the block word `word` ends an open statement when it starts a line (breakBefore): one
 * without a look ahead deciding whether it opens its block (CONDITIONS).
 */
export function endsStatementBefore(word: string): boolean {
  const entry = findEntry(word);
  return entry?.kind === BLOCK && !entry.cond;
}

/**
 * A block word that continues the statement on its own line: next to a word that takes it
 * (TAKEN_AFTER / TAKEN_BEFORE, comments between), a name in a list, or a name by the rules that
 * read keywords as names (`x =⏎ method.`), or an operand after AND / OR (`a = 1 AND⏎ case = 2`).
 */
function isAddition(input: InputStream, stack: Stack, entry: Entry, end: number) {
  if (aloneOnLine(input, entry, end) || awaitsOperand(input, stack, true)) return true;
  if (lastOf(stack) === LAST_KEYWORD && isSqlAlias(input, previousEntry(input))) return true;
  const before = TAKEN_BEFORE.get(entry.word);
  if (before !== undefined && nextWord(input, end).word === before) return true;
  if (TAKEN_AFTER.get(entry.word)?.has(statementWordBefore(input, stack))) return true;
  return usedAsName(input, stack, entry, end);
}

/**
 * The word before the input position as its statement reads it: after a chain's colon or a comma
 * of a chained statement, the word before the colon (`CALL: METHOD a,⏎ METHOD b` is `CALL METHOD
 * a. CALL METHOD b.`).
 */
function statementWordBefore(input: InputStream, stack: Stack) {
  const { c } = precedingChar(input);
  if (c === COMMA && stack.canShift(terms.MissingClose)) return undefined;
  return c === COLON || c === COMMA ? chainWord(input) : previousEntry(input)?.word;
}

/**
 * Whether a block word first on its line goes on the expression it is in: CASE / WHEN / ELSE of an
 * SQL CASE, or one inside brackets (COND / SWITCH / FOR span lines) unless a period ends its line:
 * a whole block statement (`foo( a = 1⏎ENDSELECT.`) ends the brackets left open.
 */
function staysInLine(input: InputStream, stack: Stack, term: number, end: number) {
  if (stack.canShift(terms.MissingClose)) return !periodAfter(input, end);
  return sqlCaseWord(input, term);
}

/** The zero-length token that ends what is open before the block word `term`, or its term / -1. */
function endingToken(stack: Stack, term: number, statementStart: boolean) {
  if (stack.canShift(terms.MissingClose)) return terms.MissingClose;
  if (stack.canShift(terms.structBreak)) return terms.structBreak;
  if (stack.canShift(terms.implicitPeriod)) return terms.implicitPeriod;
  if (!statementStart) return -1;
  // Otherwise the parser's error recovery closes what is open (ENDIF at a statement start).
  return endsBlocks(stack, term) ? terms.blockEnd : term;
}

// None of these declarations may start inside a procedure.
const PROCEDURE_WORDS = new Set<number>([
  terms.METHOD,
  terms.AmdpMethod,
  terms.FORM,
  terms.FUNCTION,
  terms.MODULE,
  terms.CLASS,
  terms.INTERFACE,
]);

/**
 * Whether a procedure word starting a statement in a block of an open procedure ends that block
 * (blockEnd, one each): the control blocks, and the method. METHOD then starts the next method of
 * the class (a method lacks only its ENDMETHOD); another word leaves the outermost procedure or
 * class that lacks its END keyword to error recovery, and the next one starts cleanly. Recovery
 * would rather drop the word than end two or more blocks, and costs a simulated parse per stack.
 */
function endsBlocks(stack: Stack, term: number) {
  const context = contextOf(stack);
  if (!(context.mask & IN_PROCEDURE) || !PROCEDURE_WORDS.has(term)) {
    return false;
  }

  const nextMethod = term === terms.METHOD || term === terms.AmdpMethod;
  const siblingMethod = nextMethod && (context.mask & IN_METHOD) !== 0;
  if (context.depth < 2 && !siblingMethod) {
    return false;
  }
  return stack.canShift(terms.blockEnd);
}

const SQL_CASE_TERMS = new Set([terms.CASE, terms.WHEN, terms.ELSE]);

/** Whether CASE / WHEN / ELSE starting a line inside an SQL statement belong to a CASE expression. */
function sqlCaseWord(input: InputStream, term: number) {
  return SQL_CASE_TERMS.has(term) && inSqlCase(input);
}

/** Whether a chain item goes on (`if TYPE i,` after `,`), or a macro body or native SQL is open. */
function continuesStatement(input: InputStream, stack: Stack, c: number, end: number) {
  if (c === COMMA) {
    const next = nextWord(input, end).word;
    if (next === 'type' || next === 'like' || !next) return true;
  }
  return opaque(stack);
}

/** Whether the word at the input position is the name in DATA( name ) / FINAL( name ). */
function declaredName(input: InputStream) {
  let i = precedingChar(input).at;
  if (input.peek(i) === BANG) i = precedingChar(input, i - 1).at;
  if (input.peek(i) !== LPAREN) return false;
  const decl = entryEndingAt(input, i - 1);
  if (!decl?.declaration || input.peek(i - 1 - decl.word.length) === PLUS) return false;
  // CAST data( r ) names the generic type.
  return !CONSTRUCTOR_OPERATOR_SET.has(wordBeforeEntry(input) ?? '');
}

/**
 * The entry and end of the longest hyphenated keyword (MOVE-CORRESPONDING, END-OF-DEFINITION)
 * that starts with the word in `buf` (hash `h`, ending at `end`), before `-` selects a component.
 */
function hyphenated(input: InputStream, h: number, end: number) {
  let entry = lookup(h, bufLen);
  let found = end;
  let i = end;
  let length = bufLen;
  while (input.peek(i) === MINUS && isWord(input.peek(i + 1)) && hyphenPrefixes.has(h)) {
    h = step(h, MINUS);
    if (length < 64) buf[length++] = MINUS;
    for (let c = input.peek(++i); isWord(c); c = input.peek(++i)) {
      c = fold(c);
      h = step(h, c);
      if (length < 64) buf[length++] = c;
    }
    const longer = lookup(h, length);
    if (longer) {
      entry = longer;
      found = i;
    }
  }
  return { entry, end: found };
}

// Template format options whose values are keywords (`DATE = RAW`, `STYLE = SIMPLE`).
const FORMAT_OPTIONS = wordSet('align case sign zero xsd style number date time timestamp alpha');

/**
 * Whether the word at the input position is the value of a format option in a template's `{ }`:
 * a keyword, also where it spells a type or a constant (`RAW`, `SIMPLE`, `SPACE`).
 */
function formatValue(input: InputStream, stack: Stack) {
  // `=` after a keyword is no expression operator (operatorClass): skip the read back elsewhere.
  if (lastOf(stack) !== LAST_OTHER) return false;
  const { c, at } = precedingChar(input);
  if (c !== EQUALS) return false;
  const option = entryEndingAt(input, codeBefore(input, at - 1))?.word;
  return (
    option !== undefined && FORMAT_OPTIONS.has(option) && stack.canShift(terms.InterpolationEnd)
  );
}

// Terms of the kinds that do not depend on the context.
const KIND_TERMS: number[] = [];
KIND_TERMS[TYPE] = terms.TypeName;
KIND_TERMS[CONSTANT] = terms.BuiltinConstant;
KIND_TERMS[SELF_KIND] = terms.Self;
KIND_TERMS[SYSVAR] = terms.SystemVariable;

/** The token of a known word: a format option's value is a keyword, whatever it spells. */
function knownWordTerm(input: InputStream, stack: Stack, entry: Entry, end: number) {
  if (formatValue(input, stack)) return terms.Keyword;
  if (input.peek(-1) === PLUS && statementWord(input) === 'with') return terms.Identifier;
  return wordTerm(input, stack, entry, end);
}

/** The token of a known word (table entry) at the input position that ends at `end`. */
function wordTerm(input: InputStream, stack: Stack, entry: Entry, end: number) {
  const fixed = contextFreeTerm(input, stack, entry, end);
  if (fixed >= 0) return fixed;
  const kind = entry.kind;
  if (kind === WEAK_TYPE)
    return typePosition(input, stack, end) ? terms.TypeName : terms.Identifier;
  if (kind === OPERATOR_WORD || kind === PREFIX_OPERATOR) {
    return operatorWordTerm(input, stack, entry, end);
  }
  if (entry.section && sectionStart(input, stack, end)) return terms.SectionKeyword;
  if (kind === BLOCK) return blockWordTerm(input, stack, entry, end);
  return kind === KEYWORD ? keywordTerm(input, stack, entry, end) : terms.Identifier;
}

/**
 * A keyword's token: a keyword, a logical operator (AND, IS, ...), a name, or a type: generic in
 * type position (`TYPE REF TO data`), a dictionary type named like a keyword after TYPE (`TYPE
 * timestamp`).
 */
function keywordTerm(input: InputStream, stack: Stack, entry: Entry, end: number) {
  const word = entry.word;
  if (
    GENERIC_TYPES.has(word)
      ? typePosition(input, stack, end)
      : afterType(input, stack) && !TYPE_WORDS.has(word) && !typeKeyword(input, word, end)
  ) {
    return terms.TypeName;
  }
  if (readAsName(input, stack, entry, end)) return terms.Identifier;
  if (LOGICAL_OPERATORS.has(word)) return terms.LogicalOperator;
  return word === 'in' && comparisonIn(input, stack) ? terms.OperatorWord : terms.Keyword;
}

// Words a condition starts after: `IF a IN r`, `WHERE a NOT IN @r`, `AND b IN r`.
const CONDITION_WORDS = wordSet(
  'if elseif while check assert condition where and or equiv not until having on when',
);

/**
 * Whether IN compares an operand with a range table, like EQ: after NOT (`a NOT IN r`) or after an
 * operand right after a condition word or `(`. Elsewhere it is a keyword: `FOR x IN itab`, `FIND x
 * IN text`, `IN BYTE MODE`.
 */
function comparisonIn(input: InputStream, stack: Stack) {
  if (contextOf(stack).opener === terms.EXEC) return false;
  if (lastOf(stack) === LAST_KEYWORD && previousEntry(input)?.word === 'not') return true;
  if (lastOf(stack) !== LAST_OPERAND) return false;
  return comparisonInContext(input, CONDITION_WORDS);
}

/** Whether TYPE / LIKE after a name spelled `type` is the keyword: `type TYPE string`. */
function typeKeyword(input: InputStream, word: string, end: number) {
  return (
    (word === 'type' || word === 'like') &&
    typeFollows(input, skipBlank(input, end, end + HEADER_LIMIT), word)
  );
}

// Logical operators and comparison words, highlighted like EQ / LT: `a = 1 AND b IS INITIAL`.
const LOGICAL_OPERATORS = wordSet('and or not equiv is between');

/**
 * Whether the word before the input position is the keyword TYPE (`TYPE timestamp`); not a name
 * in a list (`WITH KEY type name`).
 */
function afterType(input: InputStream, stack: Stack) {
  if (lastOf(stack) !== LAST_KEYWORD) return false;
  return previousEntry(input)?.word === 'type' && !LIST_HEADS.has(wordBeforeEntry(input) ?? '');
}

// Keywords that are also the generic types `TYPE data`, `TYPE REF TO object`.
const GENERIC_TYPES = new Set(['data', 'object']);
// Keywords that follow TYPE: `TYPE REF TO`, `TYPE STANDARD TABLE OF`, `CASE TYPE OF`, ...
const TYPE_WORDS = wordSet(
  'ref table standard sorted hashed any index line range structure response request of handle',
);

/**
 * EQ, LT, MOD, ...: operators after an operand, as the last token says (`IF dref->* CS x`, `IF
 * value CS x` when binaryOperatorAt made `value` a name), names otherwise; BIT-NOT before one.
 */
function operatorWordTerm(input: InputStream, stack: Stack, entry: Entry, end: number) {
  if (assignmentFollows(input, end)) return terms.Identifier;
  if (entry.kind === PREFIX_OPERATOR) return terms.OperatorWord;
  return lastOf(stack) === LAST_OPERAND ? terms.OperatorWord : terms.Identifier;
}

/** A block word's token: its block term, a zero-length break, a keyword or a name. */
function blockWordTerm(input: InputStream, stack: Stack, entry: Entry, end: number) {
  const block = blockToken(input, stack, entry, end);
  if (block >= 0) return block;
  return readAsName(input, stack, entry, end) ? terms.Identifier : terms.Keyword;
}

// Keywords written directly before `(` with their argument: `VALUE(rv)`, `REFERENCE(p)`,
// `RAISING RESUMABLE(cx)`.
const KEYWORDS_BEFORE_PAREN = new Set(['value', 'reference', 'resumable']);
// ABAP SQL keywords written as calls: `CAST( a AS i )`, `SUM( b ) OVER( PARTITION BY a )`,
// `FROM HIERARCHY( SOURCE ... )`.
const SQL_CALL_KEYWORDS = new Set(['cast', 'over', 'hierarchy']);

/**
 * Whether a keyword written directly before `(` is a name, as ABAP reads it: keywords stand
 * apart, and a functional call has a blank after `(` (`cleanup( lo )`, `x = read( )`,
 * `IF exists( a )`). Without the blank, `(` holds a length or a parameter: `exception(1)` is a
 * name with its length, `VALUE(rv)` and `REFERENCE(p)` the keywords.
 */
function callsName(input: InputStream, entry: Entry, end: number) {
  const kind = entry.kind;
  if (kind !== KEYWORD && kind !== BLOCK && kind !== OPERATOR_WORD && kind !== PREFIX_OPERATOR) {
    return false;
  }
  if (SQL_CALL_KEYWORDS.has(entry.word)) return false;
  const inside = input.peek(end + 1);
  return isSpace(inside) || inside === RPAREN || !KEYWORDS_BEFORE_PAREN.has(entry.word);
}

const LENGTH_SPEC_FOLLOWERS = wordSet('type like value decimals');

/** Whether `(digits)` at `end` is a declaration length spec (`DATA: sign(1) TYPE c.`). */
function isLengthSpec(input: InputStream, end: number) {
  let i = end + 1;
  const max = end + 17;
  while (i < max && input.peek(i) >= 48 && input.peek(i) <= 57) i++;
  if (i === end + 1 || i >= max || input.peek(i) !== RPAREN) return false;
  const after = skipBlank(input, i + 1, i + 1 + HEADER_LIMIT);
  const c = input.peek(after);
  if (c === PERIOD || c === COMMA) return true;
  return LENGTH_SPEC_FOLLOWERS.has(nextWord(input, after).word);
}

/** The term of a word directly before `(`, else -1. */
function termBeforeParen(input: InputStream, stack: Stack, entry: Entry, end: number) {
  // A method can have the same name as a type: string( ) vs CONV string( x ).
  if (entry.kind === TYPE) {
    return typePosition(input, stack, end) ? terms.TypeName : terms.Identifier;
  }
  if (GENERIC_TYPES.has(entry.word) && typePosition(input, stack, end)) return terms.TypeName;
  if (entry.declaration) return terms.DeclarationKeyword;
  if (entry.func) return isLengthSpec(input, end) ? terms.Identifier : terms.BuiltinFunction;
  return callsName(input, entry, end) ? terms.Identifier : -1;
}

/** Whether ANY ending at `end` is the kind of a table: `TYPE ANY TABLE`, not `a TYPE any table TYPE i`. */
function isTableKind(input: InputStream, end: number) {
  const next = nextWord(input, end);
  const after = nextWord(input, next.end).word;
  return next.word === 'table' && after !== 'type' && after !== 'like';
}

/** The term of a word before `(`, before a selector or of a fixed kind, else -1. */
function contextFreeTerm(input: InputStream, stack: Stack, entry: Entry, end: number) {
  const kind = entry.kind;
  if (input.peek(end) === LPAREN) {
    const term = termBeforeParen(input, stack, entry, end);
    if (term >= 0) return term;
  }
  // ANY is a built-in type, but also a kind of table, and after a comparison it can quantify a
  // subquery.
  if (entry.word === 'any') {
    if (isTableKind(input, end)) return terms.Keyword;
    if (lastOf(stack) === LAST_OPERATOR) {
      return startsOperand(input, entry, end) ? terms.Keyword : terms.Identifier;
    }
  }
  // No keyword comes before a selector or a table expression `[`.
  if (selectorAt(input, end) || input.peek(end) === LBRACKET) {
    // Self and system variables have kind terms.
    return kind === SELF_KIND || kind === SYSVAR ? KIND_TERMS[kind]! : terms.Identifier;
  }
  return KIND_TERMS[kind] ?? -1;
}

/** Whether PUBLIC / PROTECTED / PRIVATE at the input position opens a class section. */
function sectionStart(input: InputStream, stack: Stack, end: number) {
  return stack.canShift(terms.SectionKeyword) && nextWord(input, end).word === 'section';
}

/** A word: name, keyword, block keyword or one of the other word kinds. */
function readWord(input: InputStream, stack: Stack, prefix: number) {
  const h = readName(input, 0, prefix);
  // Only `(` comes before a declared name (possibly escaped as `DATA(!x)`): other words skip reading
  // back past comments.
  if (
    lastOf(stack) === LAST_PAREN &&
    stack.canShift(terms.VariableDefinition) &&
    declaredName(input)
  ) {
    return input.acceptToken(terms.VariableDefinition, nameEnd);
  }
  if (nameOnlyAt(input, 0)) return input.acceptToken(terms.Identifier, nameEnd);
  let entry: Entry | undefined;
  let end = nameEnd;
  if (input.peek(nameEnd) === MINUS && hyphenPrefixes.has(h)) {
    const match = hyphenated(input, h, nameEnd);
    entry = match.entry;
    end = match.end;
  } else {
    entry = lookup(h, bufLen);
  }
  if (!entry) return input.acceptToken(terms.Identifier, end);
  const term = knownWordTerm(input, stack, entry, end);
  // A keyword used as an operand may instead be a component chain (line-count).
  if (term === terms.Identifier) end = nameEnd;
  input.acceptToken(term, ENDING_TERMS[term] ? 0 : end);
}

// Tokens that end what is open before the word: zero length.
const ENDING_TERMS = new Uint8Array(TERM_TABLE_SIZE);
ENDING_TERMS[terms.structBreak] = 1;
ENDING_TERMS[terms.implicitPeriod] = 1;
ENDING_TERMS[terms.blockEnd] = 1;
ENDING_TERMS[terms.MissingClose] = 1;

const SELECTOR_STARTS = new Set([MINUS, EQUALS, TILDE, PLUS]);

/**
 * `-`, `->`, `->*`, `=>`, `~` and `+` directly after an operand select a component or offset. `~*`,
 * all columns of a table, ends the operand, and so does `~` while no name follows it yet.
 */
function readSelector(input: InputStream, ch: number) {
  const afterOperand = operandEndsAt(input, -1);
  if (ch === PLUS) readOffset(input, afterOperand);
  else if (ch === MINUS) readMinus(input, afterOperand);
  else if (ch === EQUALS) {
    if (afterOperand && selectorAt(input, 0)) input.acceptToken(terms.StaticSelector, 2);
  } else if (afterOperand) {
    if (selectorAt(input, 0)) input.acceptToken(terms.InterfaceSelector, 1);
    else input.acceptToken(terms.OperandEnd, input.peek(1) === STAR ? 2 : 1);
  }
}

/** `->`, `->*`, and `-` directly between an operand and a name. */
function readMinus(input: InputStream, afterOperand: boolean) {
  if (input.peek(1) === GT) {
    const deref = input.peek(2) === STAR;
    input.acceptToken(deref ? terms.Dereference : terms.InstanceSelector, deref ? 3 : 2);
  } else if (afterOperand && selectorAt(input, 0)) {
    input.acceptToken(terms.StructureSelector, 1);
  }
}

/**
 * `+` directly between an operand and an offset (`text+2(3)`, `date+off`): arithmetic `+` stands
 * between blanks.
 */
function readOffset(input: InputStream, afterOperand: boolean) {
  if (afterOperand && selectorAt(input, 0)) {
    input.acceptToken(terms.OffsetSelector, 1);
  }
}

/** Whether a FieldSymbol `<[a-zA-Z0-9_/$%]+>` starts at `offset`. */
function isFieldSymbolAt(input: InputStream, offset: number) {
  if (input.peek(offset) !== LT) return false;
  let i = offset + 1;
  while (isWord(input.peek(i)) || input.peek(i) === SLASH) i++;
  return i > offset + 1 && input.peek(i) === GT;
}

const isHostMarkerStart = (input: InputStream, next: number) =>
  next === LPAREN || (next === LT && isFieldSymbolAt(input, 1));

const isHostDecl = (input: InputStream, start: number, h: number) =>
  start === 1 && input.peek(nameEnd) === LPAREN && lookup(h, bufLen)?.declaration === true;

/** Host expressions: `@lv`, `@!lv`, `@( ... )`, `@DATA( ... )`, `@<fs>`; `@` without a name yet. */
function readHost(input: InputStream) {
  const next = input.peek(1);
  if (isHostMarkerStart(input, next)) return input.acceptToken(terms.HostMarker, 1);
  const start = next === BANG ? 2 : 1;
  const ch = input.peek(start);
  const prefix = ch === SLASH ? namespaceLength(input, start) : 0;
  if (!prefix && !isStart(ch)) return input.acceptToken(terms.OperandEnd, start);
  const h = readName(input, start, prefix);
  if (isHostDecl(input, start, h)) input.acceptToken(terms.HostMarker, 1);
  else input.acceptToken(terms.HostVariable, nameEnd);
}

/** Pragmas: `##NAME` with optional `[arg]` segments on the same line. */
function readPragma(input: InputStream) {
  if (input.peek(1) !== HASH) return;
  let i = 2;
  while (isPragmaName(input.peek(i))) i++;
  if (i === 2) return;
  while (input.peek(i) === LBRACKET) {
    const next = argumentEnd(input, i, Number.MAX_SAFE_INTEGER);
    if (next <= i) break;
    i = next;
  }
  input.acceptToken(terms.Pragma, i);
}

/** `"` comments, and `*` comments in column 1 (also at the start of an embedded range). */
function readComment(input: InputStream) {
  while (input.next !== NEWLINE && input.next !== -1) input.advance();
  input.acceptToken(terms.LineComment);
}

/** The `!` of an escaped name (!data): a skipped mark, the word after it is a name. */
function readNameEscape(input: InputStream) {
  // The word after it is a name: readWord asks nameOnlyAt.
  if (nameStartsAt(input, 1)) input.acceptToken(terms.nameEscape, 1);
}

/** A simple or namespaced name after an escape or association selector. */
function nameStartsAt(input: InputStream, offset: number) {
  const next = input.peek(offset);
  return isStart(next) || (next === SLASH && namespaceLength(input, offset) > 0);
}

/** Stop the greedy operator token before the opening angle bracket of a field symbol. */
function comparisonWidth(input: InputStream, ch: number) {
  if (ch !== EQUALS && ch !== LT && ch !== GT && ch !== BANG) {
    return 0;
  }
  const next = input.peek(1);
  if (next === EQUALS || (ch === LT && next === GT)) {
    return 2;
  }
  return ch === BANG ? 0 : 1;
}

/** Comments, selectors and the other tokens starting with a symbol. */
function readSymbol(input: InputStream, ch: number) {
  const width = comparisonWidth(input, ch);
  if (width && isFieldSymbolAt(input, width)) {
    input.acceptToken(terms.Operator, width);
    return;
  }
  if (ch === DQUOTE || (ch === STAR && commentAt(input, 0))) readComment(input);
  else if (ch === HASH) readPragma(input);
  else if (SELECTOR_STARTS.has(ch)) readSelector(input, ch);
  else if (ch === BACKSLASH && nameStartsAt(input, 1))
    input.acceptToken(terms.AssociationSelector, 1);
  else if (ch === AT_SIGN) readHost(input);
  else if (ch === BANG) readNameEscape(input);
}

/** Reads a native SQL double-quoted identifier (`"ID"`) inside `ExecSqlBlock`, if present. */
function readSqlQuotedIdentifier(input: InputStream): boolean {
  if (isLineSpace(input.peek(1))) return false;
  const close = findSqlQuoteClose(input, 0, Number.MAX_SAFE_INTEGER);
  if (close < 0 || !followsSqlQuoted(input, close, Number.MAX_SAFE_INTEGER, false)) return false;
  input.acceptToken(terms.Identifier, close + 1);
  return true;
}

/** Reads a multiline single-quoted SQL string (`'...'`, `''` escapes) inside `ExecSqlBlock`. */
function readSqlString(input: InputStream): boolean {
  let i = 1;
  for (;;) {
    const c = input.peek(i);
    if (c === -1) {
      input.acceptToken(terms.SqlString, i);
      return true;
    }
    if (c === QUOTE) {
      if (input.peek(i + 1) === QUOTE) {
        i += 2;
        continue;
      }
      input.acceptToken(terms.SqlString, i + 1);
      return true;
    }
    i++;
  }
}

/** Reads an embedded SQL body, comment, string, or quoted identifier when the active block expects one. */
function readEmbeddedSql(input: InputStream, stack: Stack, ch: number): boolean {
  const opener = contextOf(stack).opener;
  if (opener === terms.AmdpMethod && stack.canShift(terms.SqlScript)) return readSqlScript(input);
  if (opener === terms.EXEC && stack.canShift(terms.SqlComment)) {
    if (ch === PIPE) {
      input.acceptToken(terms.Operator, input.peek(1) === PIPE ? 2 : 1);
      return true;
    }
    return (
      readSqlComment(input, ch) ||
      (ch === QUOTE && readSqlString(input)) ||
      (ch === DQUOTE && readSqlQuotedIdentifier(input))
    );
  }
  return false;
}

/** The token at the input position, which starts with `ch`, no space. */
function readToken(input: InputStream, stack: Stack, ch: number) {
  lastByTerm ??= lastClasses(stack.parser);
  if (readEmbeddedSql(input, stack, ch)) return;
  const prefix = ch === SLASH ? namespaceLength(input, 0) : 0;
  if (prefix || isStart(ch)) readWord(input, stack, prefix);
  else readSymbol(input, ch);
}

// Whether a token is being read: an input whose `chunk` parses again reads one inside another.
let reading = false;

/** readToken inside another, which keeps its scratch state (`buf`, `nameEnd`, ...). */
function readNestedToken(input: InputStream, stack: Stack, ch: number) {
  const saved = [buf.slice(), prevBuf.slice(), bufLen, nameEnd, entryStart] as const;
  try {
    readToken(input, stack, ch);
  } finally {
    buf.set(saved[0]);
    prevBuf.set(saved[1]);
    [, , bufLen, nameEnd, entryStart] = saved;
  }
}

export const abapTokens: ExternalTokenizer = new ExternalTokenizer(
  (input, stack) => {
    const ch = input.next;
    // Spaces (about 40% of all calls) are the grammar's own token.
    if (ch <= SPACE) return;
    if (reading) return readNestedToken(input, stack, ch);
    reading = true;
    try {
      readToken(input, stack, ch);
    } finally {
      reading = false;
    }
  },
  { contextual: true },
);

/**
 * Whether no token starts at `offset` outside literals and comments: `{`, `;`, a
 * `\` before no name, control and non-ASCII characters (both halves of a surrogate pair).
 */
function startsNoToken(input: InputStream, offset: number) {
  const c = input.peek(offset);
  if (c === BACKSLASH) return !nameStartsAt(input, offset + 1);
  return c === LBRACE || c === SEMICOLON || c > TILDE || (c >= 0 && c < SPACE && !isSpace(c));
}

/**
 * Text no statement can hold, read where Lezer would otherwise start its error recovery, which
 * tries dozens of parses for every such token and stays undecided for many more. A fallback
 * tokenizer: it runs only where the others gave no token the parser can use. A period inside
 * brackets ends them (zero-length MissingClose, one each); a closing bracket that closes nothing
 * and a run of characters that start no token are Invalid, which the grammar skips. Words and the
 * other tokens out of place (a stray ENDIF) are left to error recovery.
 */
export const strayTokens: ExternalTokenizer = new ExternalTokenizer(
  (input, stack) => {
    const ch = input.next;
    if (ch === PERIOD) {
      if (stack.canShift(terms.MissingClose)) input.acceptToken(terms.MissingClose, 0);
    } else if (ch === RPAREN || ch === RBRACKET || ch === RBRACE) {
      const group = contextOf(stack).group;
      if (group && (group.mask & delimiterBit(ch)) !== 0 && stack.canShift(terms.MissingClose)) {
        input.acceptToken(terms.MissingClose, 0);
      } else input.acceptToken(terms.Invalid, 1);
    } else {
      let end = 0;
      while (startsNoToken(input, end)) end++;
      if (end > 0) input.acceptToken(terms.Invalid, end);
    }
  },
  { contextual: true, fallback: true },
);

/** The innermost loop: LOOP (AT control levels allowed directly in it) or a SELECT / WITH loop. */
type Loop = 'loop' | 'sql' | null;

/**
 * An open block or branch: the term that opened it, the innermost loop, the blocks open around it
 * (`mask`, the IN_* bits of the openers here and outside) and the one around it. The outermost
 * context (ROOT) stands for the program itself. `last` says what the token before the input
 * position was, so the word after it reads by the token the tokenizer gave, not by its spelling.
 */
interface BlockContext {
  opener: number;
  loop: Loop;
  mask: number;
  hash: number;
  /** Open blocks and branches, this one included. */
  depth: number;
  parent: BlockContext | null;
  /** Delimiters in this statement, so a mismatched closer can still close an outer group. */
  group: { outer: BlockContext; mask: number } | null;
  /** The class of the last token (LAST_OPEN, ...). */
  last: LastClass;
  /** This block's contexts by `last`, shared by all of them. */
  lasts: BlockContext[];
}

// What the last token was. An operand ends (a name, literal or `)`); an operator awaits one (`=`,
// `+` after an operand or as a sign, EQ, BIT-NOT, `{` in a template); a keyword (AND and IS too);
// something else (`*` after SELECT, `#`, a selector); or a statement, list or bracket opens, `(`
// apart (a declared name follows it).
const LAST_OPEN = 0;
const LAST_OPERAND = 1;
const LAST_OPERATOR = 2;
const LAST_KEYWORD = 3;
const LAST_OTHER = 4;
const LAST_PAREN = 5;
// Tokens that leave `last` as it is: comments, pragmas, `!`, Invalid, spaces, template text.
const LAST_KEPT = -1;
// Operator: its class depends on the token before it.
const LAST_BY_OPERATOR = -2;

// Only concrete classes index the context cache and contribute to the hash.
// The two negative instructions are resolved on shift or while walking a reused tree.
type LastClass =
  | typeof LAST_OPEN
  | typeof LAST_OPERAND
  | typeof LAST_OPERATOR
  | typeof LAST_KEYWORD
  | typeof LAST_OTHER
  | typeof LAST_PAREN;
type LastAction = LastClass | typeof LAST_KEPT | typeof LAST_BY_OPERATOR;

function actionFor(term: number): LastAction {
  return (lastByTerm?.[term] ?? LAST_KEPT) as LastAction;
}

/** The class of the last token at `stack`. */
const lastOf = (stack: Stack) => contextOf(stack).last;

// Classes by term, built from the parser's term names when the first token is read (readToken,
// lastClasses).
let lastByTerm: Int8Array | null = null;

const OPERAND_TERMS = [
  terms.Identifier,
  terms.TypeName,
  terms.BuiltinFunction,
  terms.BuiltinConstant,
  terms.Self,
  terms.SystemVariable,
  terms.VariableDefinition,
  terms.HostVariable,
  terms.FieldSymbol,
  terms.Number,
  terms.String,
  terms.SqlString,
  terms.Dereference,
  terms.OperandEnd,
  terms.InterpolationEnd,
];
const OTHER_TERMS = [
  terms.StructureSelector,
  terms.OffsetSelector,
  terms.InstanceSelector,
  terms.StaticSelector,
  terms.InterfaceSelector,
  terms.AssociationSelector,
  terms.HostMarker,
  terms.MacroParameter,
];
const KEPT_TERMS = [
  terms.LineComment,
  terms.SqlComment,
  terms.Pragma,
  terms.nameEscape,
  terms.Invalid,
];
const OPEN_TERMS = [
  terms.implicitPeriod,
  terms.structBreak,
  terms.blockEnd,
  terms.SqlScript,
  terms.MissingClose,
];
// Punctuation the terms file does not name, by its name in the parser.
const delimiterByTerm = new Uint8Array(TERM_TABLE_SIZE);
delimiterByTerm[terms.InterpolationStart] = RBRACE;
const closingTerms = new Set([terms.InterpolationEnd, terms.MissingClose]);
function delimiterBit(close: number) {
  if (close === RPAREN) return 1;
  return close === RBRACKET ? 2 : 4;
}

const OPEN_NAMES = new Set(['[', ',', ':', '.']);
const OPERAND_NAMES = new Set([')', ']']);

/**
 * The class of each term (LAST_*): keywords are the remaining terms the parser names in its tree
 * (block keywords, Keyword, DeclarationKeyword, ...); unnamed terms (spaces, template text) keep
 * the class.
 */
function lastClasses(parser: LRParser) {
  const classes = new Int8Array(Math.max(TERM_TABLE_SIZE, parser.nodeSet.types.length)).fill(
    LAST_KEPT,
  );
  for (let term = 1; term < classes.length; term++) {
    const name = parser.getName(term);
    if (name === '(') {
      delimiterByTerm[term] = RPAREN;
      classes[term] = LAST_PAREN;
    } else if (OPEN_NAMES.has(name)) {
      if (name === '[') delimiterByTerm[term] = RBRACKET;
      classes[term] = LAST_OPEN;
    } else if (OPERAND_NAMES.has(name)) {
      closingTerms.add(term);
      classes[term] = LAST_OPERAND;
    } else if (/^[A-Z]/u.test(name)) classes[term] = LAST_KEYWORD;
  }
  const set = (list: number[], value: LastAction) => {
    for (const term of list) classes[term] = value;
  };
  set(OPERAND_TERMS, LAST_OPERAND);
  set(OTHER_TERMS, LAST_OTHER);
  set(KEPT_TERMS, LAST_KEPT);
  set(OPEN_TERMS, LAST_OPEN);
  set([terms.OperatorWord, terms.InterpolationStart], LAST_OPERATOR);
  set([terms.Operator], LAST_BY_OPERATOR);
  return classes;
}

/**
 * The class after an operator that follows a token of class `last`: a binary operator after an
 * operand, a sign after an operator (`x = - total`). Elsewhere it is no expression operator:
 * `SELECT *`, `VALUE #`, `DATE = ISO`, `WRITE: /`.
 */
function operatorClass(last: LastClass) {
  return last === LAST_OPERAND || last === LAST_OPERATOR ? LAST_OPERATOR : LAST_OTHER;
}

/** `context` with the last token's class `last`. */
function withLast(context: BlockContext, last: LastClass) {
  if (context.last === last) return context;
  return (context.lasts[last] ??= { ...context, last });
}

/**
 * The class of the last token in `node`, a node an incremental parse reuses after a token of class
 * `before`: back from its last leaf past the tokens that keep the class; an operator takes its
 * class from the token before it. A statement (also one a repeat node ends with) or a template
 * counts as a whole.
 */
function lastIn(node: Tree, before: LastClass) {
  const cursor = node.cursor();
  let operator = false;
  for (;;) {
    const last = lastLeafClass(cursor);
    if (last === LAST_BY_OPERATOR) operator = true;
    else if (last !== LAST_KEPT) return operator ? operatorClass(last) : last;
    if (!previousLeaf(cursor)) return operator ? operatorClass(before) : before;
  }
}

/** Moves `cursor` down the last children to a leaf, a statement or a template; its class. */
function lastLeafClass(cursor: TreeCursor) {
  for (;;) {
    if (
      cursor.type.isTop ||
      NODES[cursor.type.id] ||
      cursor.type.id === terms.Statement ||
      cursor.type.name === 'BlockHeader'
    )
      return LAST_OPEN;
    if (cursor.type.id === terms.StringTemplate) return LAST_OPERAND;
    if (!cursor.lastChild()) return actionFor(cursor.type.id);
  }
}

/** Moves `cursor` to the node before it inside the node it started in; false at its start. */
function previousLeaf(cursor: TreeCursor) {
  while (!cursor.prevSibling()) if (!cursor.parent()) return false;
  return true;
}

/**
 * Blocks open at most this deep: a block word deeper is a plain word. Lezer cuts its parse stack
 * at about 2,800 states, a block or branch takes one, and the cut builds trees that differ by
 * where it fell (incremental parses differ from fresh ones) or, with nested CASE / WHEN, a tree
 * buffer that iterating throws on.
 */
export const MAX_BLOCK_DEPTH = 1000;

/**
 * The depth, for the context hash, where blocks in a reused node could reach MAX_BLOCK_DEPTH, else
 * 0. index.ts reuses no node of a tree that nests blocks MAX_BLOCK_DEPTH / 2 deep, so a node reused
 * no deeper than that stays under the cap, as it did where it was built; deeper, only a node built
 * at that same depth is reused, not one that blocks pasted above it pushed down.
 */
const deepAt = (depth: number) => (depth > MAX_BLOCK_DEPTH / 2 ? depth : 0);

// Block and branch nodes by the term that opens them (shifted once, reduced once).
const NODE_OF = new Uint16Array(TERM_TABLE_SIZE);
const NODES = new Uint8Array(TERM_TABLE_SIZE);
for (const [opener, node] of [
  [terms.CLASS, terms.ClassBlock],
  [terms.INTERFACE, terms.InterfaceBlock],
  [terms.SectionKeyword, terms.SectionBlock],
  [terms.METHOD, terms.MethodBlock],
  [terms.AmdpMethod, terms.MethodBlock],
  [terms.FORM, terms.FormBlock],
  [terms.FUNCTION, terms.FunctionBlock],
  [terms.MODULE, terms.ModuleBlock],
  [terms.EventKeyword, terms.EventBlock],
  [terms.FlowEvent, terms.EventBlock],
  [terms.IF, terms.IfBlock],
  [terms.ELSEIF, terms.ElseIfBranch],
  [terms.ELSE, terms.ElseBranch],
  [terms.CASE, terms.CaseBlock],
  [terms.WHEN, terms.WhenBranch],
  [terms.LOOP, terms.LoopBlock],
  [terms.AT, terms.AtBlock],
  [terms.DO, terms.DoBlock],
  [terms.WHILE, terms.WhileBlock],
  [terms.TRY, terms.TryBlock],
  [terms.CATCH, terms.CatchBranch],
  [terms.CLEANUP, terms.CleanupBranch],
  [terms.SELECT, terms.SelectBlock],
  [terms.WITH, terms.WithBlock],
  [terms.CATCH_SYSTEM_EXCEPTIONS, terms.CatchSystemExceptionsBlock],
  [terms.PROVIDE, terms.ProvideBlock],
  [terms.ON, terms.OnChangeBlock],
  [terms.CHAIN, terms.ChainBlock],
  [terms.TEST_SEAM, terms.TestSeamBlock],
  [terms.TEST_INJECTION, terms.TestInjectionBlock],
  [terms.ENHANCEMENT, terms.EnhancementBlock],
  [terms.ENHANCEMENT_SECTION, terms.EnhancementSectionBlock],
  [terms.DEFINE, terms.DefineBlock],
  [terms.EXEC, terms.ExecSqlBlock],
] as const) {
  NODE_OF[opener] = node;
  NODES[node] = 1;
}
const LOOP_CODE = { loop: 1, sql: 2 } as const;

/** The innermost loop inside a block opened by `opener`. */
function loopIn(parent: BlockContext, opener: number): Loop {
  if (opener === terms.LOOP) return 'loop';
  if (opener === terms.SELECT || opener === terms.WITH) return 'sql';
  return parent.loop;
}

/** The context inside the block `opener` opens in `parent`; its keyword is the last token. */
function open(parent: BlockContext, opener: number): BlockContext {
  const loop = loopIn(parent, opener);
  const mask = parent.mask | (MASK_OF[opener] ?? 0);
  const depth = parent.depth + 1;
  const hash = ((opener * 3 + (loop ? LOOP_CODE[loop] : 0)) * 64 + mask) * 1024 + deepAt(depth);
  const lasts: BlockContext[] = [];
  return (lasts[LAST_KEYWORD] = {
    opener,
    group: null,
    loop,
    mask,
    hash,
    depth,
    parent,
    last: LAST_KEYWORD,
    lasts,
  });
}

const ROOT: BlockContext = {
  opener: -1,
  group: null,
  loop: null,
  mask: 0,
  hash: 0,
  depth: 0,
  parent: null,
  last: LAST_OPEN,
  lasts: [],
};
ROOT.lasts[LAST_OPEN] = ROOT;

// Parentheses in opaque macro and EXEC SQL bodies are plain tokens, except inside templates.
function tracksGroup(context: BlockContext, term: number): boolean {
  return (
    term === terms.InterpolationStart ||
    context.group !== null ||
    (context.opener !== terms.DEFINE && context.opener !== terms.EXEC)
  );
}

/**
 * The open blocks and branches, innermost first, and the class of the last token. How a statement
 * start reads (WHEN, ELSE, CATCH, AT, an implicit period) depends on the blocks, so an incremental
 * parse may reuse a node only under the same innermost block: its hash. Every block pushes on its
 * opening keyword and pops when its node is reduced. How a word reads also depends on the class of
 * the last token, so it is part of the hash too: Lezer reuses nodes inside statements.
 */
export const blockContext: ContextTracker<BlockContext> = new ContextTracker<BlockContext>({
  start: ROOT,
  shift(context, term) {
    if (NODE_OF[term]) return open(context, term);
    const close = delimiterByTerm[term];
    if (close && tracksGroup(context, term)) {
      // A closer inside a template cannot reach a parenthesis outside the interpolation.
      const mask = close === RBRACE ? 0 : (context.group?.mask ?? 0);
      const group = { outer: context, mask: mask | delimiterBit(close) };
      context = { ...context, group, lasts: [] };
    } else if (context.group && closingTerms.has(term)) {
      context = context.group.outer;
    }
    const last = actionFor(term);
    if (last === LAST_KEPT) return context;
    return withLast(context, last === LAST_BY_OPERATOR ? operatorClass(context.last) : last);
  },
  reduce(context, term) {
    // A template is an operand: its last token, `|` or a line end, is not named.
    if (term === terms.StringTemplate) return withLast(context, LAST_OPERAND);
    if (!NODES[term]) return context;
    // Error recovery can leave inner frames open: close up to the block that ends.
    for (let c = context; c.parent; c = c.parent) {
      if (NODE_OF[c.opener] === term) return withLast(c.parent, context.last);
    }
    return context;
  },
  hash: (context) => (context.hash * 8 + context.last) * 8 + (context.group?.mask ?? 0),
  // A reused block header skips the shift of its opening keyword: open the block here.
  reuse(context, node) {
    if (node.type.name !== 'BlockHeader') return withLast(context, lastIn(node, context.last));
    const cursor = node.cursor();
    const opened =
      cursor.firstChild() && NODE_OF[cursor.type.id] ? open(context, cursor.type.id) : context;
    return withLast(opened, LAST_OPEN);
  },
});
