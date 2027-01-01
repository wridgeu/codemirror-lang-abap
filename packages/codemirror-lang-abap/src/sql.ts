import { type Language, LanguageSupport } from '@codemirror/language';
import { type Input, parseMixed, type Parser, type SyntaxNodeRef } from '@lezer/common';

import { lineStart, type Span, sqlBody } from './blocks.ts';
import { abap, type AbapConfig, abapLanguage } from './index.ts';
import { withFastParser } from './nodes.ts';

/** Offset after a SQL string (`'...'`), block comment (`/*...*\/`), or `--` line comment at `i`. */
function sqlSkipEnd(text: string, i: number): number {
  if (text[i] === "'") {
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] !== "'") continue;
      if (text[j + 1] === "'") j++;
      else return j + 1;
    }
    return text.length;
  }
  if (text.startsWith('/*', i)) {
    const end = text.indexOf('*/', i + 2);
    return end === -1 ? text.length : end + 2;
  }
  if (text.startsWith('--', i)) {
    const end = text.indexOf('\n', i + 2);
    return end === -1 ? text.length : end;
  }
  return i;
}

/** A quote followed by whitespace or the end of the line, unlike a quoted SQL name. */
const startsComment = (text: string, i: number) =>
  text[i] === '"' && /^(?:$|[ \t\r\n])/u.test(text[i + 1] ?? '');

/** Line-start ABAP `"` comments in AMDP SQLScript, skipping SQL strings and block comments. */
function amdpQuoteComments(text: string, offset: number): Span[] {
  const spans: Span[] = [];
  let lineFrom = 0;
  for (let i = 0; i < text.length;) {
    const skip = sqlSkipEnd(text, i);
    if (skip > i) {
      const lastNl = text.lastIndexOf('\n', skip - 1);
      if (lastNl >= lineFrom) lineFrom = lastNl + 1;
      i = skip;
      continue;
    }
    const ch = text[i]!;
    if (ch === '\n') {
      lineFrom = ++i;
    } else if (startsComment(text, i) && /^[ \t]*$/u.test(text.slice(lineFrom, i))) {
      const end = text.indexOf('\n', i);
      const to = end === -1 ? text.length : end;
      spans.push({ from: offset + lineFrom, to: offset + to });
      i = to;
    } else {
      i++;
    }
  }
  return spans;
}

/**
 * Mount the SQL on SqlScript itself. After a lookup in an ABAP comment, Lezer can resume
 * resolveInner at that token and bypass an overlay on its parent MethodBlock.
 * The parent still owns blank lines and indentation outside the token, even in an empty method.
 */
function sqlRanges(ref: SyntaxNodeRef, input: Input): Span[] {
  const script = ref.name === 'SqlScript';
  const body = script ? ref : sqlBody(ref, input);
  if (!body) return [];
  const ranges: Span[] = [];
  let { from } = body;
  if (script) {
    for (const comment of amdpQuoteComments(input.read(body.from, body.to), body.from)) {
      ranges.push({ from, to: comment.from });
      from = comment.to;
    }
  } else {
    // A comment between ENDMETHOD or ENDEXEC and its period is outside the SQL body.
    for (
      let child = ref.node.firstChild!.nextSibling;
      child && child.from < body.to;
      child = child.nextSibling
    ) {
      if (child.name === 'LineComment') {
        ranges.push({ from, to: lineStart(child, input) });
      } else if (child.name === 'SqlScript') {
        // Indentation before an ABAP comment belongs to ABAP for line commenting.
        const start = input.read(child.from, Math.min(child.from + 2, child.to));
        ranges.push({ from, to: startsComment(start, 0) ? lineStart(child, input) : child.from });
      } else {
        continue;
      }
      from = child.to;
    }
  }
  ranges.push({ from, to: body.to });
  return ranges.filter((range) => range.from < range.to);
}

/** A parse wrapper that parses EXEC SQL bodies and AMDP SQLScript bodies with `sql`. */
function sqlInside(sql: Parser) {
  return parseMixed((node, input) => {
    const overlay = sqlRanges(node, input);
    return overlay.length ? { parser: sql, overlay } : null;
  });
}

/**
 * ABAP with native SQL: EXEC SQL ... ENDEXEC bodies and AMDP method bodies (`METHOD m BY
 * DATABASE PROCEDURE ...`) are parsed, highlighted and completed as `sql`, such as
 * `sql({ dialect: PLSQL })` from @codemirror/lang-sql. The rest is `abap(config)`.
 */
export function abapWithSql(sql: LanguageSupport | Language, config?: AbapConfig): LanguageSupport {
  const sqlLanguage = sql instanceof LanguageSupport ? sql.language : sql;
  const language = withFastParser(abapLanguage.configure({ wrap: sqlInside(sqlLanguage.parser) }));
  return new LanguageSupport(language, [
    abap(config).support,
    sql instanceof LanguageSupport ? sql.support : [],
  ]);
}
