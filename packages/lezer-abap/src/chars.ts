import type { InputStream } from '@lezer/lr';

// Character codes and classes, and the reads ahead that the tokenizer and the statement scan share.
// Everything works on char codes from `input.peek`, offsets relative to the input position.

/** The input, or a part of it (statementOutline in statement.ts). */
export type Chars = Pick<InputStream, 'peek'>;

/** `c` in lower case (ASCII letters only). */
export const fold = (c: number) => (c >= 65 && c <= 90 ? c | 32 : c);

// Character classes.
const WORD = 1;
const START = 2;
const chars = Uint8Array.from({ length: 128 }, (_, c) => {
  const ch = String.fromCharCode(c);
  if (/[a-zA-Z_%$]/u.test(ch)) return WORD | START;
  return /[0-9]/u.test(ch) ? WORD : 0;
});
export const isWord = (c: number) => c >= 0 && c < 128 && (chars[c]! & WORD) !== 0;
export const isStart = (c: number) => c >= 0 && c < 128 && (chars[c]! & START) !== 0;

const TAB = 9;
export const NEWLINE = 10;
const CR = 13;
export const SPACE = 32;
export const BANG = 33;
export const AMPERSAND = 38;
export const DQUOTE = 34;
export const HASH = 35;
export const QUOTE = 39;
export const LPAREN = 40;
export const RPAREN = 41;
export const STAR = 42;
export const PLUS = 43;
export const COMMA = 44;
export const MINUS = 45;
export const PERIOD = 46;
export const SLASH = 47;
export const COLON = 58;
export const SEMICOLON = 59;
export const LT = 60;
export const EQUALS = 61;
export const GT = 62;
export const QUESTION = 63;
export const AT_SIGN = 64;
export const LBRACKET = 91;
export const BACKSLASH = 92;
export const RBRACKET = 93;
export const BACKQUOTE = 96;
export const LBRACE = 123;
export const PIPE = 124;
export const RBRACE = 125;
export const TILDE = 126;

export const isSpace = (c: number) => c === SPACE || c === NEWLINE || c === TAB || c === CR;
/** Whether `c` stands between two lines: a line break, or what `peek` gives outside the input. */
const isLineBreak = (c: number) => c === NEWLINE || c === -1;
/** Whether `c` opens a literal or template (`'`, backquote, `|`). */
export const isQuote = (c: number) => c === QUOTE || c === BACKQUOTE || c === PIPE;

/** Whether `c` ends the operand before it: `.`, `,`, `)` or `]`. */
export const endsOperand = (c: number) =>
  c === PERIOD || c === COMMA || c === RPAREN || c === RBRACKET;

/** Whether an operand ends at `offset` (word char, `)`, `]`, `>`, or dereference `->*`). */
export function operandEndsAt(input: Chars, offset: number): boolean {
  const c = input.peek(offset);
  if (c === STAR) return input.peek(offset - 1) === GT && input.peek(offset - 2) === MINUS;
  return isWord(c) || c === RPAREN || c === RBRACKET || c === GT;
}

/** Whether a comment starts at `offset`: `"` anywhere, `*` in column 1. */
export function commentAt(input: Chars, offset: number) {
  const c = input.peek(offset);
  return c === DQUOTE || (c === STAR && isLineBreak(input.peek(offset - 1)));
}

/** Offset after the comment or pragma at `offset`, or `offset` without one. */
export function noteEnd(input: Chars, offset: number) {
  if (commentAt(input, offset)) return lineEnd(input, offset);
  return input.peek(offset) === HASH ? pragmaEnd(input, offset) : offset;
}

/** Offset of the next character after spaces, comments and pragmas, from `offset`. */
export function skipBlank(input: Chars, offset: number) {
  let i = offset;
  for (;;) {
    const end = isSpace(input.peek(i)) ? i + 1 : noteEnd(input, i);
    if (end === i) return i;
    i = end;
  }
}

/** ABAP lines have at most 255 characters. */
const LINE_LENGTH = 255;

/** The text from `offset` to its line end, at most as long as an ABAP line. */
export function lineText(input: Chars, offset: number) {
  let text = '';
  for (let i = offset; i < offset + LINE_LENGTH; i++) {
    const c = input.peek(i);
    if (isLineBreak(c)) break;
    text += String.fromCharCode(c);
  }
  return text;
}

/** Whether nothing but blanks, pragmas and a comment follows on the line from `offset`. */
export function endsLine(input: Chars, offset: number) {
  let i = offset;
  for (;;) {
    const c = input.peek(i);
    if (isLineBreak(c)) return true;
    if (isSpace(c)) {
      i++;
    } else {
      const end = noteEnd(input, i);
      if (end === i) return false;
      i = end;
    }
  }
}

const isDigit = (c: number) => c >= 48 && c <= 57;
const isPragmaChar = (c: number) =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || isDigit(c) || c === 95;

/** Whether the length of an operand stands at `offset`: `data(72)`. */
export function lengthAt(input: Chars, offset: number): boolean {
  if (input.peek(offset) !== LPAREN) return false;
  let i = offset + 1;
  while (isDigit(input.peek(i))) i++;
  return i > offset + 1 && input.peek(i) === RPAREN;
}

/** Offset after the pragma at `offset` (`##NAME`, `##NAME[argument]`), or `offset` without one. */
export function pragmaEnd(input: Chars, offset: number) {
  if (input.peek(offset) !== HASH || input.peek(offset + 1) !== HASH) return offset;
  let i = offset + 2;
  while (isPragmaChar(input.peek(i))) i++;
  if (i === offset + 2) return offset;
  const limit = offset + LINE_LENGTH;
  while (input.peek(i) === LBRACKET && i < limit) {
    let j = i + 1;
    for (let c = input.peek(j); c !== RBRACKET; c = input.peek(++j)) {
      if (isLineBreak(c) || j >= limit) return i;
    }
    i = j + 1;
  }
  return i;
}

/** Offset of the line break (or input end) from `offset`. */
export function lineEnd(input: Chars, offset: number) {
  let i = offset;
  while (!isLineBreak(input.peek(i))) i++;
  return i;
}

/** Whether only blanks come before the input position on its line. */
export function atLineStart(input: Chars) {
  let i = -1;
  while (isSpace(input.peek(i)) && input.peek(i) !== NEWLINE) i--;
  return isLineBreak(input.peek(i));
}

/** The end of the word characters from `offset`. */
export function wordEnd(input: Chars, offset: number) {
  let i = offset;
  while (isWord(input.peek(i))) i++;
  return i;
}

/** A `/namespace/` prefix length at `offset`, or 0. */
export function namespaceLength(input: Chars, offset: number) {
  if (input.peek(offset) !== SLASH) return 0;
  const i = wordEnd(input, offset + 1);
  return i > offset + 1 && input.peek(i) === SLASH && isStart(input.peek(i + 1))
    ? i + 1 - offset
    : 0;
}

/** Whether a name, simple or with its namespace, starts at `offset`. */
export const nameStartsAt = (input: Chars, offset: number) =>
  isStart(input.peek(offset)) || namespaceLength(input, offset) > 0;

/**
 * The lower-case word (with `-` and `/`) after the blanks at `offset`, or '', and the offset after
 * it; at most a line of it, or each word in a long run of them would read on to its end.
 */
export function nextWord(input: Chars, offset: number) {
  const start = skipBlank(input, offset);
  let word = '';
  for (
    let c = input.peek(start);
    (isWord(c) || c === MINUS || c === SLASH) && word.length < LINE_LENGTH;
    c = input.peek(start + word.length)
  ) {
    word += String.fromCharCode(fold(c));
  }
  return { word, end: start + word.length };
}

/** The offset after the name, maybe escaped (`!name`), after the blanks at `offset`, if there is one. */
export function nameEnd(input: Chars, offset: number) {
  const start = skipBlank(input, offset);
  return nextWord(input, input.peek(start) === BANG ? start + 1 : start).end;
}
