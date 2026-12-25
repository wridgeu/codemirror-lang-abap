import { ExternalTokenizer, type InputStream, type Stack } from '@lezer/lr';

import { blockToken } from './blocks.ts';
import {
  BACKSLASH,
  BANG,
  GT,
  EQUALS,
  LBRACE,
  LBRACKET,
  LPAREN,
  MINUS,
  PERIOD,
  PLUS,
  RBRACE,
  RBRACKET,
  RPAREN,
  SEMICOLON,
  SPACE,
  TILDE,
  isSpace,
  isStart,
  lineText,
  nameStartsAt,
  namespaceLength,
  nextWord,
  operandEndsAt,
  skipBlank,
} from './chars.ts';
import { type Context, afterKeyword, contextOf } from './context.ts';
import {
  BLOCK,
  CONSTANT,
  KEYWORD,
  OPERATOR_WORD,
  PREFIX_OPERATOR,
  SELF_KIND,
  SYSVAR,
  TYPE,
  WEAK_TYPE,
  type Word,
  readKnown,
  readName,
  wordSet,
} from './entries.ts';
import {
  GENERIC_TYPES,
  TYPE_WORDS,
  declaresType,
  isAssigned,
  readsAsName,
  startsOperand,
} from './names.ts';
import { readNativeSql } from './native-sql.ts';
import * as terms from './parser.terms.ts';
import { CONSTRUCTOR_OPERATOR_SET } from './statement.ts';
import { readSymbol, selectorAt } from './symbols.ts';

// The external tokenizers. One reads every word and every symbol that depends on what is around it;
// the other one, where nothing else fits, skips text that is no ABAP. A word reads by the tokens
// before it, which the context holds (context.ts), and by the text after it: look ahead stays
// within the statement, mostly within a few characters.

const TYPE_KEYWORDS = new Set(['type', 'like']);
const TABLE_KINDS = new Set(['table', 'range']);
const REF = new Set(['ref']);

/**
 * Whether a type name ending at `end` is in type position: TYPE i, LIKE, TABLE OF, RANGE OF, REF
 * TO, a constructor operator's type before `(` (CONV i( y ); in AT NEW x, x is a name), or AS
 * directly before `)` (CAST( a AS i )); other AS name aliases (`AS b`).
 */
function typePosition(input: InputStream, context: Context, end: number) {
  if (afterKeyword(context, TYPE_KEYWORDS)) return true;
  const before = context.keyword?.word;
  if (before === 'of') return afterKeyword(context.before!, TABLE_KINDS);
  // `ref` is a keyword only in a type: `MOVE ref TO i` reads it as a name.
  if (before === 'to') return afterKeyword(context.before!, REF);
  if (input.peek(end) === LPAREN)
    return before === 'as' || afterKeyword(context, CONSTRUCTOR_OPERATOR_SET);
  return before === 'as' && input.peek(skipBlank(input, end)) === RPAREN;
}

/** Whether ANY ending at `end` is the kind of a table: `TYPE ANY TABLE`, not `a TYPE any table TYPE i`. */
function isTableKind(input: InputStream, end: number) {
  const next = nextWord(input, end);
  return next.word === 'table' && !TYPE_KEYWORDS.has(nextWord(input, next.end).word);
}

// Keywords written directly before `(` with their argument: `VALUE(rv)`, `REFERENCE(p)`,
// `RAISING RESUMABLE(cx)`.
const KEYWORDS_BEFORE_PAREN = new Set(['value', 'reference', 'resumable']);
// ABAP SQL keywords written as calls: `CAST( a AS i )`, `SUM( b ) OVER( PARTITION BY a )`,
// `FROM HIERARCHY( SOURCE ... )`.
const SQL_CALL_KEYWORDS = new Set(['cast', 'over', 'hierarchy']);
const KEYWORD_KINDS: ReadonlySet<number> = new Set([
  KEYWORD,
  BLOCK,
  OPERATOR_WORD,
  PREFIX_OPERATOR,
]);
const LENGTH = /^\(\d+\)/u;

/**
 * The term of a word directly before `(`, else -1: a functional call has a blank after `(` and
 * keywords stand apart, so a keyword there is a name (`cleanup( lo )`, `IF exists( a )`). Without
 * the blank, `(` holds a length or a parameter: `exception(1)` and `sign(1)` are names with their
 * length, `VALUE(rv)` and `REFERENCE(p)` keywords.
 */
function termBeforeParen(input: InputStream, context: Context, { entry, end }: Word) {
  const { kind, word } = entry;
  // A method can have the same name as a type: string( ) vs CONV string( x ).
  if (kind === TYPE || GENERIC_TYPES.has(word)) {
    if (typePosition(input, context, end)) return terms.TypeName;
    if (kind === TYPE) return terms.Identifier;
  }
  if (entry.declaration) return terms.DeclarationKeyword;
  if (entry.func)
    return LENGTH.test(lineText(input, end)) ? terms.Identifier : terms.BuiltinFunction;
  if (!KEYWORD_KINDS.has(kind) || SQL_CALL_KEYWORDS.has(word)) return -1;
  const inside = input.peek(end + 1);
  const holdsArgument = !isSpace(inside) && inside !== RPAREN;
  return holdsArgument && KEYWORDS_BEFORE_PAREN.has(word) ? -1 : terms.Identifier;
}

// Terms of the kinds that do not depend on the context.
const KIND_TERMS: ReadonlyMap<number, number> = new Map([
  [TYPE, terms.TypeName],
  [CONSTANT, terms.BuiltinConstant],
  [SELF_KIND, terms.Self],
  [SYSVAR, terms.SystemVariable],
]);

/** The term of a word before `(`, before a selector or of a fixed kind, else -1. */
function contextFreeTerm(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  if (input.peek(end) === LPAREN) {
    const term = termBeforeParen(input, context, word);
    if (term >= 0) return term;
  }
  // ANY is a built-in type, but also a kind of table, and after a comparison it can quantify a
  // subquery.
  if (entry.word === 'any') {
    if (isTableKind(input, end)) return terms.Keyword;
    if (context.last === 'operator') {
      return startsOperand(input, word) ? terms.Keyword : terms.Identifier;
    }
  }
  // No keyword, type or constant comes before a selector or a table expression `[`.
  const selected = selectorAt(input, end) || input.peek(end) === LBRACKET;
  if (selected && entry.kind !== SELF_KIND && entry.kind !== SYSVAR) return terms.Identifier;
  return KIND_TERMS.get(entry.kind) ?? -1;
}

/**
 * EQ, LT, MOD, ...: operators after an operand, as the last token says (`IF dref->* CS x`, `IF
 * value CS x` when names.ts made `value` a name), names otherwise; BIT-NOT before one.
 */
function operatorWordTerm(input: InputStream, context: Context, { entry, end }: Word) {
  if (isAssigned(input, end)) return terms.Identifier;
  const operator = entry.kind === PREFIX_OPERATOR || context.last === 'operand';
  return operator ? terms.OperatorWord : terms.Identifier;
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
function comparisonIn({ block, last, keyword, expression }: Context) {
  if (block.opener === terms.EXEC) return false;
  if (last !== 'operand') return keyword?.word === 'not';
  // Not the first argument of a constructor operator: `FILTER ty( lt IN rt WHERE a = b )`.
  if (expression!.last === 'paren') return expression!.before!.last !== 'type';
  return afterKeyword(expression!, CONDITION_WORDS);
}

// Logical operators and comparison words, highlighted like EQ / LT: `a = 1 AND b IS INITIAL`.
const LOGICAL_OPERATORS = wordSet('and or not equiv is between');

/**
 * A keyword's token: a keyword, a logical operator (AND, IS, ...), a name, or a type: generic in
 * type position (`TYPE REF TO data`), a dictionary type named like a keyword after TYPE (`TYPE
 * timestamp`).
 */
function keywordTerm(input: InputStream, context: Context, known: Word) {
  const { word } = known.entry;
  const isType = GENERIC_TYPES.has(word)
    ? typePosition(input, context, known.end)
    : context.keyword?.word === 'type' &&
      !TYPE_WORDS.has(word) &&
      !declaresType(input, word, known.end);
  if (isType) return terms.TypeName;
  if (readsAsName(input, context, known)) return terms.Identifier;
  if (LOGICAL_OPERATORS.has(word)) return terms.LogicalOperator;
  return word === 'in' && comparisonIn(context) ? terms.OperatorWord : terms.Keyword;
}

/** A block word's token: its block term, a zero-length break, a keyword or a name. */
function blockWordTerm(input: InputStream, stack: Stack, word: Word) {
  const block = blockToken(input, stack, word);
  if (block >= 0) return block;
  return readsAsName(input, contextOf(stack), word) ? terms.Identifier : terms.Keyword;
}

// Template format options whose values are keywords (`DATE = RAW`, `STYLE = SIMPLE`).
const FORMAT_OPTIONS = wordSet('align case sign zero xsd style number date time timestamp alpha');

/**
 * Whether the word is the value of a format option in a template's `{ }`: a keyword, also where it
 * spells a type or a constant (`RAW`, `SIMPLE`, `SPACE`). The `=` after a keyword is no operator.
 */
const isFormatValue = ({ last, before, group }: Context) =>
  last === 'other' && group?.close === RBRACE && afterKeyword(before!, FORMAT_OPTIONS);

/** The token of the known word at the input position. */
function wordTerm(input: InputStream, stack: Stack, word: Word) {
  const context = contextOf(stack);
  if (isFormatValue(context)) return terms.Keyword;
  // The name of a common table expression: `WITH +data AS ( ... )`.
  if (input.peek(-1) === PLUS && context.first === 'with') return terms.Identifier;
  const fixed = contextFreeTerm(input, context, word);
  if (fixed >= 0) return fixed;
  const { entry, end } = word;
  if (entry.section && stack.canShift(terms.SectionKeyword)) {
    if (nextWord(input, end).word === 'section') return terms.SectionKeyword;
  }
  switch (entry.kind) {
    case WEAK_TYPE:
      return typePosition(input, context, end) ? terms.TypeName : terms.Identifier;
    case OPERATOR_WORD:
    case PREFIX_OPERATOR:
      return operatorWordTerm(input, context, word);
    case BLOCK:
      return blockWordTerm(input, stack, word);
    case KEYWORD:
      return keywordTerm(input, context, word);
    default:
      return terms.Identifier;
  }
}

/**
 * Whether the word at the input position can only be a name, whatever it spells: an escaped
 * `!name` or a component after a selector (`lo->data`, `zif~final`).
 */
function nameOnly(input: InputStream) {
  const c = input.peek(-1);
  if (c === BANG || c === TILDE || c === BACKSLASH) return true;
  if (c === PLUS || c === MINUS) return operandEndsAt(input, -2);
  return c === GT && (input.peek(-2) === MINUS || input.peek(-2) === EQUALS);
}

// Tokens that end what is open before the word: zero length.
const ENDINGS: ReadonlySet<number> = new Set([
  terms.structBreak,
  terms.implicitPeriod,
  terms.blockEnd,
  terms.MissingClose,
]);

/** A word: name, keyword, block keyword or one of the other word kinds. */
function readWord(input: InputStream, stack: Stack, prefix: number) {
  const name = readName(input, 0, prefix);
  const { last, before } = contextOf(stack);
  // `DATA(name)`, also escaped: `DATA(!name)`.
  if (last === 'paren' && before!.last === 'declaration') {
    input.acceptToken(terms.VariableDefinition, name.end);
    return;
  }
  const word = nameOnly(input) ? null : readKnown(input, name);
  const term = word ? wordTerm(input, stack, word) : terms.Identifier;
  if (ENDINGS.has(term)) input.acceptToken(term, 0);
  // A keyword used as an operand may instead be a component chain (`line-count`).
  else input.acceptToken(term, word && term !== terms.Identifier ? word.end : name.end);
}

export const abapTokens: ExternalTokenizer = new ExternalTokenizer(
  (input, stack) => {
    const ch = input.next;
    // Spaces (about 40% of all calls) are the grammar's own token.
    if (ch <= SPACE || readNativeSql(input, stack, ch)) return;
    const prefix = namespaceLength(input, 0);
    if (prefix > 0 || isStart(ch)) readWord(input, stack, prefix);
    else readSymbol(input);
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
 * brackets ends them (zero-length MissingClose, one each), and so does a closing bracket the ones
 * inside its own group; one that closes nothing and a run of characters that start no token are
 * Invalid, which the grammar skips. Words and the other tokens out of place (a stray ENDIF) are
 * left to error recovery.
 */
export const strayTokens: ExternalTokenizer = new ExternalTokenizer(
  (input, stack) => {
    const ch = input.next;
    const closer = ch === RPAREN || ch === RBRACKET || ch === RBRACE;
    const ends = ch === PERIOD || contextOf(stack).group?.closers.has(ch);
    if (ends && stack.canShift(terms.MissingClose)) {
      input.acceptToken(terms.MissingClose, 0);
      return;
    }
    let end = 0;
    if (closer) end = 1;
    else while (startsNoToken(input, end)) end++;
    if (end > 0) input.acceptToken(terms.Invalid, end);
  },
  { contextual: true, fallback: true },
);
