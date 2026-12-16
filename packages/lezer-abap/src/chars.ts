import type { InputStream } from '@lezer/lr';

// Character codes and classes, and the line helpers the tokenizer and the statement scan share.
// Everything works on char codes from `input.peek`, offsets relative to the input position.

/** What the scans read: a tokenizer's input stream, or the whole text (index.ts). */
export type Chars = Pick<InputStream, 'peek'>;

/** `c` in lower case (ASCII letters only). */
export const fold = (c: number) => (c >= 65 && c <= 90 ? c | 32 : c);

// Character classes.
const WORD = 1;
const START = 2;
const chars = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  const ch = String.fromCharCode(c);
  if (/[a-zA-Z_%$]/u.test(ch)) chars[c] = WORD | START;
  else if (/[0-9]/u.test(ch)) chars[c] = WORD;
}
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
export const isLineSpace = (c: number) => c === SPACE || c === TAB || c === CR;
/** Whether `c` opens a literal or template (`'`, backquote, `|`). */
export const isQuote = (c: number) => c === QUOTE || c === BACKQUOTE || c === PIPE;

/** Whether an operand ends at `offset` (word char, `)`, `]`, `>`, or dereference `->*`). */
export function operandEndsAt(input: Chars, offset: number): boolean {
  const c = input.peek(offset);
  if (c === STAR) return input.peek(offset - 1) === GT && input.peek(offset - 2) === MINUS;
  return isWord(c) || c === RPAREN || c === RBRACKET || c === GT;
}

// Look-ahead bounds: words of a statement header, and a whole SELECT / WITH statement (a word
// crossing it is read as far as its item, 32 characters: readItemWord).
export const HEADER_LIMIT = 256;
export const STATEMENT_LIMIT = 4000;

/** Whether a comment starts at `offset`: `"` anywhere, `*` in column 1. */
export function commentAt(input: Chars, offset: number) {
  const c = input.peek(offset);
  if (c === DQUOTE) return true;
  if (c !== STAR) return false;
  const before = input.peek(offset - 1);
  return before === NEWLINE || before === -1;
}

/**
 * Offset of the last line break (or of the input start's -1) before `offset`, at most back to
 * `min` (returned when none is found). Scans forward in growing windows: the input stream caches
 * text forward from a position, so a backward scan fetches a new chunk for every character in
 * CodeMirror's line-chunked input.
 */
export function lineBreakBefore(input: Chars, offset: number, min: number) {
  let to = offset;
  for (let size = 64; to > min; size *= 2) {
    const from = Math.max(to - size, min);
    let found = null;
    for (let j = from; j < to; j++) {
      const c = input.peek(j);
      if (c === NEWLINE || c === -1) found = j;
    }
    if (found !== null) return found;
    to = from;
  }
  return min;
}

/** Offset of the next character after spaces and comments, from `offset`, at most to `limit`. */
export function skipBlank(input: Chars, offset: number, limit: number) {
  let i = offset;
  while (i < limit) {
    if (isSpace(input.peek(i))) i++;
    else if (commentAt(input, i)) i = lineEnd(input, i, limit);
    else break;
  }
  return i;
}

/** Whether `c` may stand in a pragma name: `[a-zA-Z0-9_]`, not the word characters `%` / `$`. */
export const isPragmaName = (c: number) => isWord(c) && c !== 37 && c !== 36;

// Per-input cache of a line segment known to contain no `]`, avoiding quadratic rescanning on
// repeated unterminated pragma arguments (`##a[. ##a[. ...`) without retaining finished inputs.
const noBracketLine = new WeakMap<object, { from: number; to: number }>();

/**
 * Offset after the pragma at `offset`, as `readPragma` in tokens.ts reads it (`##`, a name
 * of at least one `[a-zA-Z0-9_]`, then `[argument]`s without `]` or a line break), or `offset`
 * when none starts there. A pragma never crosses its line end; `limit` is returned when the read
 * reaches it before the pragma ends (the caller reads again with a further limit).
 */
export function pragmaEnd(input: Chars, offset: number, limit: number): number {
  if (input.peek(offset) !== HASH || input.peek(offset + 1) !== HASH) return offset;
  let i = offset + 2;
  while (i < limit && isPragmaName(input.peek(i))) i++;
  if (i === offset + 2) return i < limit ? offset : limit;
  for (let next = argumentEnd(input, i, limit); next > i; next = argumentEnd(input, i, limit)) {
    i = next;
  }
  return i;
}

/** Finds `]` on the current line from `start` up to `limit`, or caches no-`]` and returns null. */
function findBracketClose(input: Chars, start: number, limit: number, pos: number): number | null {
  let i = start;
  while (i < limit) {
    const c = input.peek(i);
    if (c === RBRACKET) return i + 1;
    if (c === NEWLINE || c === -1) {
      noBracketLine.set(input, { from: pos + start - 1, to: pos + i });
      return null;
    }
    i++;
  }
  return limit;
}

/** Offset after the pragma argument `[...]` at `offset`, `offset` when none is there, or `limit`. */
export function argumentEnd(input: Chars, offset: number, limit: number): number {
  if (offset >= limit || input.peek(offset) !== LBRACKET) return Math.min(offset, limit);
  const pos = 'pos' in input && typeof input.pos === 'number' ? input.pos : 0;
  const abs = pos + offset;
  const cached = noBracketLine.get(input);
  if (cached && abs >= cached.from && abs < cached.to) {
    return pos + limit > cached.to ? offset : limit;
  }
  const closed = findBracketClose(input, offset + 1, limit, pos);
  return closed === null ? offset : closed;
}

/** Offset of the line break (or input end) from `offset`, at most `limit`. */
export function lineEnd(input: Chars, offset: number, limit: number) {
  let i = offset;
  while (i < limit && input.peek(i) !== NEWLINE && input.peek(i) !== -1) i++;
  return i;
}
