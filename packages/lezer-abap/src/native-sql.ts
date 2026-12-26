import type { InputStream, Stack } from '@lezer/lr';

import {
  COLON,
  DQUOTE,
  MINUS,
  NEWLINE,
  PERIOD,
  PIPE,
  QUOTE,
  SLASH,
  STAR,
  TILDE,
  atLineStart,
  commentAt,
  endsLine,
  isSpace,
  isStart,
  lineEnd,
  lineText,
  nameEnd,
  nextWord,
  skipBlank,
  wordEnd,
} from './chars.ts';
import { contextOf } from './context.ts';
import * as terms from './parser.terms.ts';

// SQL that is no ABAP: the SQLScript body of an AMDP method, one opaque token, and the comments,
// strings and quoted names of EXEC SQL blocks.

/** A quoted name (`"ID"`, `"Order ID"`), not an ABAP comment (`" done`, `"done "ok"`). */
const QUOTED_NAME = /^"(?!\s)(?:[^"]|"")+"(?![\w%$!"])/u;

/**
 * Whether a statement ends behind the word that ends at `end`: its period follows, maybe after
 * pragmas, and no column after that (`endexec.id`, `endexec.*`, `endexec."ID"`). A quoted text that
 * ends the line is a comment, not a column, after a word first on its line (`atStart`).
 */
function endsStatement(input: InputStream, end: number, atStart: boolean) {
  const i = skipBlank(input, end);
  if (input.peek(i) !== PERIOD) return false;
  const text = lineText(input, i + 1);
  const column = /^[\w%$*]/u.exec(text) ?? QUOTED_NAME.exec(text);
  if (!column) return true;
  return atStart && column[0].startsWith('"') && text.slice(column[0].length).trim() === '';
}

/** Whether the closing word ends its line: a quoted name behind it is an alias (`endexec "ID"`). */
const isLast = (input: InputStream, end: number) =>
  endsLine(input, end) && !QUOTED_NAME.test(lineText(input, end).trimStart());

/**
 * Whether the closing word that ends at `end` (ENDMETHOD, ENDEXEC) ends the SQL before it: as a
 * statement, or alone on its line (`atStart`) while its period is still missing.
 */
export const closesSql = (input: InputStream, end: number, atStart: boolean) =>
  (atStart && isLast(input, end)) || endsStatement(input, end, atStart);

/** The END keywords of the blocks around SQL. */
const CLOSERS = new Set(['endexec', 'endmethod', 'endclass']);

/**
 * Whether quoted text or a comment ends at `i` even if it is not closed: at the end of the input, or
 * of the line above an END keyword (`ENDMETHOD.`). A quote stands there before its partner is typed,
 * and would take the methods below.
 */
function cutsText(input: InputStream, i: number) {
  const c = input.peek(i);
  if (c !== NEWLINE) return c === -1;
  const start = i + 1 + lineText(input, i + 1).search(/\S|$/u);
  if (!isStart(input.peek(start))) return false;
  const { word, end } = nextWord(input, start);
  return CLOSERS.has(word) && closesSql(input, end, true);
}

/** The offset after the SQL comment at `i` (`--` to the line end, or `/* ... *\/`), or `i`. */
function commentEnd(input: InputStream, i: number) {
  const c = input.peek(i);
  const next = input.peek(i + 1);
  if (c === MINUS && next === MINUS) return lineEnd(input, i);
  if (c !== SLASH || next !== STAR) return i;
  let end = i + 2;
  for (; !cutsText(input, end); end++) {
    if (input.peek(end) === STAR && input.peek(end + 1) === SLASH) return end + 2;
  }
  return end;
}

/**
 * The offset after the `'` string or `"` name at `i`: it may span lines, and a doubled quote is
 * part of it.
 */
function quotedEnd(input: InputStream, i: number) {
  const quote = input.peek(i);
  let end = i + 1;
  for (; !cutsText(input, end); end++) {
    if (input.peek(end) !== quote) continue;
    if (input.peek(end + 1) !== quote) return end + 1;
    end++;
  }
  return end;
}

/** The offset after the comment, the quoted text or else the character at `i` in SQLScript. */
function stepEnd(input: InputStream, i: number) {
  const c = input.peek(i);
  if (c === QUOTE) return quotedEnd(input, i);
  if (c === DQUOTE) {
    // `" comment` is an ABAP line comment; `"SCHEMA"` is a quoted SQL name (which may span lines).
    return isSpace(input.peek(i + 1)) ? lineEnd(input, i) : quotedEnd(input, i);
  }
  // As in ABAP, `*` in column 1 starts a comment.
  if (commentAt(input, i)) return lineEnd(input, i);
  return Math.max(commentEnd(input, i), i + 1);
}

/** The offset after the method name (`meth` or `intf~meth`) that follows METHOD at `end`. */
function methodNameEnd(input: InputStream, end: number) {
  const name = nameEnd(input, end);
  return input.peek(name) === TILDE ? nameEnd(input, name + 1) : name;
}

/**
 * Whether BY DATABASE follows the name in the METHOD header from `end`: an AMDP method, with an
 * SQLScript body. Reads only those words: a header without its period would otherwise scan on into
 * the methods after it.
 */
export function byDatabase(input: InputStream, end: number) {
  const by = nextWord(input, methodNameEnd(input, end));
  return by.word === 'by' && nextWord(input, by.end).word === 'database';
}

/**
 * Whether the word at `i`, the first of its line, ends an SQLScript body: `ENDMETHOD.` /
 * `ENDCLASS.`, or (when the ENDMETHOD is missing) `METHOD name.` / `METHOD name BY` / `CLASS name
 * DEFINITION|IMPLEMENTATION`, not an SQLScript column or alias named like them (`method,`).
 */
function endsSqlScript(input: InputStream, i: number) {
  // A quoted name (`"SCHEMA"."T"`) starts no ABAP word: nextWord would skip it as a comment.
  if (!isStart(input.peek(i))) return false;
  const { word, end } = nextWord(input, i);
  if (word === 'endmethod' || word === 'endclass') return closesSql(input, end, true);
  if (word === 'class') {
    const kind = nextWord(input, nameEnd(input, end)).word;
    return kind === 'definition' || kind === 'implementation';
  }
  if (word !== 'method') return false;
  const name = methodNameEnd(input, end);
  return nextWord(input, name).word === 'by' || endsStatement(input, name, true);
}

/**
 * The length of the SQLScript body at the input position: up to the line that ends it
 * (endsSqlScript), in comments and quoted text only one of an END keyword, or to the end of the input.
 */
function sqlScriptLength(input: InputStream) {
  // The offset of the line while only blanks were read in it, then null.
  let line: number | null = 0;
  let i = 0;
  for (let c = input.peek(0); c !== -1; c = input.peek(i)) {
    if (c === NEWLINE) line = ++i;
    else if (isSpace(c)) i++;
    else if (line !== null && endsSqlScript(input, i)) break;
    else {
      line = null;
      i = stepEnd(input, i);
    }
  }
  return line ?? i;
}

/** The token of native SQL in an EXEC SQL block that ABAP reads otherwise: its term and length. */
function execSqlToken(input: InputStream, ch: number): [term: number, length: number] | null {
  const comment = commentEnd(input, 0);
  if (comment > 0) return [terms.SqlComment, comment];
  if (ch === PIPE) return [terms.Operator, input.peek(1) === PIPE ? 2 : 1];
  if (ch === QUOTE) return [terms.SqlString, quotedEnd(input, 0)];
  // A host variable, whatever it spells: `:row`, `:endexec`.
  if (isStart(ch) && input.peek(-1) === COLON) return [terms.Identifier, wordEnd(input, 0)];
  if (ch !== DQUOTE) return null;
  const name = QUOTED_NAME.exec(lineText(input, 0));
  return name && [terms.Identifier, name[0].length];
}

/** Reads the SQLScript body or the native SQL token at the input position, if it is one. */
export function readNativeSql(input: InputStream, stack: Stack, ch: number): boolean {
  // canShift alone would tell, but asking it at every token takes a fifth of the parse time.
  const { opener } = contextOf(stack).block;
  if (opener === terms.AmdpMethod && stack.canShift(terms.SqlScript)) {
    // A comment behind the header's period is ABAP.
    if (ch === DQUOTE && !atLineStart(input)) return false;
    const length = sqlScriptLength(input);
    if (length === 0) return false;
    input.acceptToken(terms.SqlScript, length);
    return true;
  }
  if (opener !== terms.EXEC || !stack.canShift(terms.SqlComment)) return false;
  const token = execSqlToken(input, ch);
  if (token) input.acceptToken(...token);
  return token !== null;
}
