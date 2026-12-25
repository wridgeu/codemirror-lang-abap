import type { InputStream } from '@lezer/lr';

import {
  AT_SIGN,
  BACKSLASH,
  BANG,
  DQUOTE,
  EQUALS,
  GT,
  HASH,
  LPAREN,
  LT,
  MINUS,
  PLUS,
  SLASH,
  STAR,
  TILDE,
  commentAt,
  isWord,
  lengthAt,
  lineEnd,
  nameStartsAt,
  namespaceLength,
  operandEndsAt,
  pragmaEnd,
} from './chars.ts';
import { lookup, readName } from './entries.ts';
import * as terms from './parser.terms.ts';

// The tokens that start with a symbol and read by more than their own characters: comments,
// pragmas, selectors, host variables and the `!` of escaped names. The grammar reads the others.

/** Whether a field symbol (`<fs>`) starts at `offset`. */
function isFieldSymbolAt(input: InputStream, offset: number) {
  if (input.peek(offset) !== LT) return false;
  let i = offset + 1;
  while (isWord(input.peek(i)) || input.peek(i) === SLASH) i++;
  return i > offset + 1 && input.peek(i) === GT;
}

/** Whether a name, maybe escaped (`!name`), starts at `offset`. */
const anyNameAt = (input: InputStream, offset: number) =>
  nameStartsAt(input, input.peek(offset) === BANG ? offset + 1 : offset);

/**
 * Whether the symbol at `offset`, directly behind an operand, selects something of it: a component
 * (`-comp`, `->attr`, `=>attr`, `~col`), a dynamic one (`-(name)`) or an offset (`+2(3)`, `+off`,
 * `+<fs>`). Arithmetic `-` and `+` stand between blanks.
 */
export function selectorAt(input: InputStream, offset: number) {
  const next = input.peek(offset + 1);
  switch (input.peek(offset)) {
    case MINUS:
      return next === GT || next === LPAREN || isWord(next) || anyNameAt(input, offset + 1);
    case PLUS:
      return isWord(next) || isFieldSymbolAt(input, offset + 1) || anyNameAt(input, offset + 1);
    case EQUALS:
      return next === GT;
    case TILDE:
      return anyNameAt(input, offset + 1);
    default:
      return false;
  }
}

const SELECTORS: ReadonlyMap<number, number> = new Map([
  [MINUS, terms.StructureSelector],
  [PLUS, terms.OffsetSelector],
  [EQUALS, terms.StaticSelector],
  [TILDE, terms.InterfaceSelector],
]);

/**
 * `-`, `->`, `->*`, `=>`, `~` or `+` as a selector. `~*`, all columns of a table, ends the operand,
 * and so does `~` while no name follows it yet.
 */
function readSelector(input: InputStream) {
  const ch = input.next;
  if (ch === MINUS && input.peek(1) === GT) {
    const all = input.peek(2) === STAR;
    input.acceptToken(all ? terms.Dereference : terms.InstanceSelector, all ? 3 : 2);
  } else if (!operandEndsAt(input, -1)) return;
  else if (selectorAt(input, 0)) input.acceptToken(SELECTORS.get(ch)!, ch === EQUALS ? 2 : 1);
  else if (ch === TILDE) input.acceptToken(terms.OperandEnd, input.peek(1) === STAR ? 2 : 1);
}

/** Host expressions: `@lv`, `@!lv`, `@( ... )`, `@DATA( ... )`, `@<fs>`; `@` without a name yet. */
function readHost(input: InputStream) {
  const start = input.peek(1) === BANG ? 2 : 1;
  if (input.peek(1) === LPAREN || isFieldSymbolAt(input, 1)) {
    input.acceptToken(terms.HostMarker, 1);
  } else if (nameStartsAt(input, start)) {
    const { hash, end } = readName(input, start, namespaceLength(input, start));
    const declares = start === 1 && input.peek(end) === LPAREN && !lengthAt(input, end);
    if (declares && lookup(input, hash, start, end)?.declaration) {
      input.acceptToken(terms.HostMarker, 1);
    } else input.acceptToken(terms.HostVariable, end);
  } else input.acceptToken(terms.OperandEnd, start);
}

function readComment(input: InputStream) {
  if (commentAt(input, 0)) input.acceptToken(terms.LineComment, lineEnd(input, 0));
}

function readPragma(input: InputStream) {
  const end = pragmaEnd(input, 0);
  if (end > 0) input.acceptToken(terms.Pragma, end);
}

/** A mark directly before a name. */
const markOf = (term: number) => (input: InputStream) => {
  if (nameStartsAt(input, 1)) input.acceptToken(term, 1);
};

const READERS: ReadonlyMap<number, (input: InputStream) => void> = new Map([
  [DQUOTE, readComment],
  [STAR, readComment],
  [HASH, readPragma],
  [MINUS, readSelector],
  [PLUS, readSelector],
  [EQUALS, readSelector],
  [TILDE, readSelector],
  [AT_SIGN, readHost],
  [BACKSLASH, markOf(terms.AssociationSelector)],
  // The grammar skips the mark; the word behind it is a name (nameOnly in tokens.ts).
  [BANG, markOf(terms.nameEscape)],
]);

// The symbols that make up the grammar's Operator.
const OPERATOR_SYMBOLS = new Set(Array.from('=<>!~?&+-*/^', (symbol) => symbol.codePointAt(0)!));

/**
 * The length of the operator that ends at a field symbol, or 0. The grammar's Operator takes every
 * symbol it can, so it would take the `<` of the field symbol too: `a =<fs>`, `WRITE /<fs>`.
 */
function operatorBeforeFieldSymbol(input: InputStream) {
  let end = 0;
  while (OPERATOR_SYMBOLS.has(input.peek(end))) {
    end++;
    if (isFieldSymbolAt(input, end)) return end;
  }
  return 0;
}

/** Reads the token that starts with the symbol at the input position, unless it is one of the grammar's own. */
export function readSymbol(input: InputStream) {
  const operator = operatorBeforeFieldSymbol(input);
  if (operator > 0) input.acceptToken(terms.Operator, operator);
  // The last token accepted counts: `a+<fs>` is an offset, `*<fs>` in column 1 a comment.
  READERS.get(input.next)?.(input);
}
