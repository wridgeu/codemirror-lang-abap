import { ExternalTokenizer, type InputStream, type Stack } from '@lezer/lr';

import { blockToken } from './blocks.ts';
import {
  BACKQUOTE,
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
  isWord,
  lengthAt,
  nameStartsAt,
  namespaceLength,
  nextWord,
  operandEndsAt,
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
  type Word,
  readKnown,
  readName,
  wordSet,
} from './entries.ts';
import { KEYWORD_TYPES } from './keywords.ts';
import { isAssigned, isDeclared, isTypeName, readsAsName, startsOperand } from './names.ts';
import { readNativeSql } from './native-sql.ts';
import * as terms from './parser.terms.ts';
import { CONSTRUCTOR_OPERATOR_SET, PARAMETER_STATEMENTS, SQL_STATEMENTS } from './statement.ts';
import { readSymbol, selectorAt } from './symbols.ts';

// The external tokenizers. One reads every word and every symbol that depends on what is around it;
// the other one, where nothing else fits, skips text that is no ABAP. A word reads by the tokens
// before it, which the context holds (context.ts), and by the text after it: look ahead stays
// within the statement, mostly within a few characters.

const TYPE_KEYWORDS = new Set(['type', 'like']);
const TABLE_KINDS = new Set(['table', 'range']);
const REF = new Set(['ref']);
const CAST = new Set(['cast']);
const BEFORE_SOURCE = new Set(['from', 'join']);

/**
 * Whether the word is in the brackets of a function or CAST, `AVG( a AS dec( 1, 1 ) )`, but not of a
 * data source: `FROM hierarchy_descendants( SOURCE h AS x )`.
 */
function inFunction({ group }: Context) {
  if (!group) return false;
  const { outer } = group;
  return (
    afterKeyword(outer, CAST) ||
    (outer.last === 'operand' && !afterKeyword(outer.before!, BEFORE_SOURCE))
  );
}

/**
 * Whether a type name ending at `end` is in type position: TYPE i (LIKE takes a data object), TABLE
 * OF, RANGE OF, REF TO, a constructor operator's type before `(` (CONV i( y ); in AT NEW x, x is a
 * name), AS in an ABAP SQL function (CAST( a AS i )); other AS name aliases (`AS b`), or directly
 * before its literal (char`a`).
 */
function typePosition(input: InputStream, context: Context, end: number) {
  const before = context.keyword?.word;
  if (before === 'type' || input.peek(end) === BACKQUOTE) return true;
  if (before === 'of') return afterKeyword(context.before!, TABLE_KINDS);
  // `ref` is a keyword only in a type: `MOVE ref TO i` reads it as a name.
  if (before === 'to') return afterKeyword(context.before!, REF);
  if (before === 'as') return inFunction(context);
  return input.peek(end) === LPAREN && afterKeyword(context, CONSTRUCTOR_OPERATOR_SET);
}

/** Whether ANY ending at `end` is the kind of a table: `TYPE ANY TABLE`, not `a TYPE any table TYPE i`. */
function isTableKind(input: InputStream, end: number) {
  const next = nextWord(input, end);
  return next.word === 'table' && !TYPE_KEYWORDS.has(nextWord(input, next.end).word);
}

const KEYWORD_KINDS: ReadonlySet<number> = new Set([
  KEYWORD,
  BLOCK,
  OPERATOR_WORD,
  PREFIX_OPERATOR,
]);
// The keywords written directly before `(`, with the statements that have them: `VALUE(rv)`,
// `REFERENCE(p)`, `RAISING RESUMABLE(cx)`, `CAST( a AS i )`, `SUM( b ) OVER( PARTITION BY a )`,
// `FROM HIERARCHY( SOURCE ... )`.
const KEYWORDS_BEFORE_PAREN: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['value', PARAMETER_STATEMENTS],
  ['reference', PARAMETER_STATEMENTS],
  ['resumable', PARAMETER_STATEMENTS],
  ['cast', SQL_STATEMENTS],
  ['over', SQL_STATEMENTS],
  ['hierarchy', SQL_STATEMENTS],
]);

/**
 * The term of a word directly before `(`, null if that does not tell. Keywords stand apart from
 * `(`, apart from a few (KEYWORDS_BEFORE_PAREN), so one there names a method or a variable with its
 * length: `cleanup( lo )`, `IF exists( a )`, `data(72)`, `sign(1)`.
 */
function termBeforeParen(input: InputStream, context: Context, { entry, end }: Word) {
  const { kind, word } = entry;
  // A method can have the same name as a type: string( ) vs CONV string( x ).
  if (kind === TYPE || KEYWORD_TYPES.has(word)) {
    if (typePosition(input, context, end)) return terms.TypeName;
    if (kind === TYPE) return terms.Identifier;
  }
  if (!KEYWORD_KINDS.has(kind) && !entry.func) return null;
  if (lengthAt(input, end)) return terms.Identifier;
  if (entry.declaration) return terms.DeclarationKeyword;
  if (entry.func) return terms.BuiltinFunction;
  const isKeyword = KEYWORDS_BEFORE_PAREN.get(word)?.has(context.first);
  return isKeyword ? terms.Keyword : terms.Identifier;
}

// Terms of the kinds that do not depend on the context.
const KIND_TERMS: ReadonlyMap<number, number> = new Map([
  [CONSTANT, terms.BuiltinConstant],
  [SELF_KIND, terms.Self],
  [SYSVAR, terms.SystemVariable],
]);

/** The term of a word before `(`, before a selector or of a fixed kind, else null. */
function contextFreeTerm(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  if (input.peek(end) === LPAREN) {
    const term = termBeforeParen(input, context, word);
    if (term !== null) return term;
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
  return KIND_TERMS.get(entry.kind) ?? null;
}

// Words a condition starts after: `IF a IN r`, `WHERE a NOT IN @r`, `AND b IN r`; also the results of a
// CASE in ABAP SQL, which it can go on after: `ELSE b END EQ c`.
const CONDITION_WORDS = wordSet(`
  if elseif while check assert condition where and or equiv not until having on when then else
`);

/**
 * Whether an operand after `context` can be compared: after a condition word, the WITH of SUBMIT or no
 * keyword at all, as in brackets and in the call of a macro. Elsewhere operands stand side by side:
 * `PERFORM f USING ls lt`, `SORT lt BY x y z`.
 */
function comparesAfter({ last, keyword, before, first }: Context) {
  if (keyword) {
    return CONDITION_WORDS.has(keyword.word) || (keyword.word === 'with' && first === 'submit');
  }
  // Not a declared variable: `INTO DATA(a) IN BYTE MODE`.
  if (last === 'declaration') return false;
  // Not the first argument of a constructor operator: `FILTER ty( lt IN rt WHERE a = b )`.
  return last !== 'paren' || before!.last !== 'type';
}

// Operator words that calculate; the others compare.
const CALCULATIONS = wordSet('div mod bit-and bit-or bit-xor');

/**
 * EQ, LT, MOD, ...: operators after an operand, as the last token says (`IF dref->* CS x`, `IF
 * value CS x` when names.ts made `value` a name), names otherwise, also of parameters (`IMPORTING a
 * TYPE i m TYPE i`); BIT-NOT before one.
 */
function operatorWordTerm(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  if (isAssigned(input, end) || isDeclared(input, context, word)) return terms.Identifier;
  if (entry.kind === PREFIX_OPERATOR) return terms.OperatorWord;
  const isOperator =
    context.last === 'operand' &&
    (CALCULATIONS.has(entry.word) || comparesAfter(context.expression!));
  return isOperator ? terms.OperatorWord : terms.Identifier;
}

/**
 * Whether IN compares an operand with a range table, like EQ: `a IN r`, `a NOT IN r`. Elsewhere it is
 * a keyword: `FOR x IN itab`, `FIND x IN text`, `IN BYTE MODE`.
 */
const comparisonIn = ({ last, keyword, expression }: Context) =>
  last === 'operand' ? comparesAfter(expression!) : keyword?.word === 'not';

// Logical operators and comparison words, highlighted like EQ / LT: `a = 1 AND b IS INITIAL`.
const LOGICAL_OPERATORS = wordSet('and or not equiv is between');

/**
 * A keyword's token: a keyword, a logical operator (AND, IS, ...), a name, or a type: generic in
 * type position (`TYPE REF TO data`), a dictionary type named like a keyword after TYPE (`TYPE
 * timestamp`).
 */
function keywordTerm(input: InputStream, context: Context, known: Word) {
  const { word } = known.entry;
  const isType = KEYWORD_TYPES.has(word)
    ? typePosition(input, context, known.end)
    : isTypeName(input, context, known);
  if (isType) return terms.TypeName;
  if (readsAsName(input, context, known)) return terms.Identifier;
  if (LOGICAL_OPERATORS.has(word)) return terms.LogicalOperator;
  return word === 'in' && comparisonIn(context) ? terms.OperatorWord : terms.Keyword;
}

// Template format options whose values are keywords (`DATE = RAW`, `STYLE = SIMPLE`).
const FORMAT_OPTIONS = wordSet('align case sign zero xsd style number date time timestamp alpha');

/**
 * Whether the word is the value of a format option in a template's `{ }`: a keyword, also where it
 * spells a type or a constant (`RAW`, `SIMPLE`, `SPACE`).
 */
const isFormatValue = ({ last, before, group }: Context) =>
  last === 'operator' && group?.close === RBRACE && afterKeyword(before!, FORMAT_OPTIONS);

/** The token of the known word at the input position. */
function wordTerm(input: InputStream, stack: Stack, word: Word) {
  const context = contextOf(stack);
  if (isFormatValue(context)) return terms.Keyword;
  // The name of a common table expression: `WITH +data AS ( ... )`.
  if (input.peek(-1) === PLUS && context.first === 'with') return terms.Identifier;
  const fixed = contextFreeTerm(input, context, word);
  if (fixed !== null) return fixed;
  switch (word.entry.kind) {
    case TYPE:
      return typePosition(input, context, word.end) ? terms.TypeName : terms.Identifier;
    case OPERATOR_WORD:
    case PREFIX_OPERATOR:
      return operatorWordTerm(input, context, word);
    case BLOCK:
      return blockToken(input, stack, word) ?? keywordTerm(input, context, word);
    case KEYWORD:
      return keywordTerm(input, context, word);
    default:
      return terms.Identifier;
  }
}

/**
 * Whether the word at the input position can only be a name, whatever it spells: an escaped
 * `!name`, a component after a selector (`lo->data`, `zif~final`) or the rest of a name.
 */
function nameOnly(input: InputStream) {
  const c = input.peek(-1);
  // `MESSAGE e507(0m)`: a name can start with digits there.
  if (c === BANG || c === TILDE || c === BACKSLASH || isWord(c)) return true;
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

// What is missing where no token fits: the period of an END keyword (`ENDIF⏎ x = 1.`), and the
// ENDMETHOD of an AMDP method, whose body holds no statement.
const MISSING = [terms.implicitPeriod, terms.blockEnd];

/**
 * Text no statement can hold and tokens missing before other text, read where Lezer would otherwise
 * start its error recovery, which tries dozens of parses for every such token and may drop words or
 * blocks that are right: it is left only for the end of the text. A fallback tokenizer: it runs only
 * where the others gave no token the parser can use. A period inside brackets ends them (zero-length
 * MissingClose, one each), and so does a closing bracket the ones inside its own group; one that
 * closes nothing and a run of characters that start no token are Invalid, which the grammar skips.
 */
export const fallbackTokens: ExternalTokenizer = new ExternalTokenizer(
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
    const missing = ch < 0 ? undefined : MISSING.find((term) => stack.canShift(term));
    if (end > 0) input.acceptToken(terms.Invalid, end);
    else if (missing) input.acceptToken(missing, 0);
  },
  { contextual: true, fallback: true },
);
