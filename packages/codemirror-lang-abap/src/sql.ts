import { type Language, LanguageSupport } from '@codemirror/language';
import { type Input, parseMixed, type Parser, type SyntaxNode } from '@lezer/common';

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
    } else if (
      ch === '"' &&
      /^[ \t]*$/u.test(text.slice(lineFrom, i)) &&
      /^(?:$|[ \t\r\n])/u.test(text[i + 1] ?? '')
    ) {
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
 * `body` without the ABAP comments in it: in SQL, their `"` would open a quoted name. The blanks
 * before a comment stay ABAP too: CodeMirror comments a line out in the language it starts in.
 */
function withoutComments(block: SyntaxNode, body: Span, input: Input): Span[] {
  const ranges: Span[] = [];
  let { from } = body;
  if (block.name === 'ExecSqlBlock') {
    for (const comment of block.getChildren('LineComment')) {
      // A comment may also stand between ENDEXEC and its period.
      ranges.push({ from, to: Math.min(lineStart(comment, input), body.to) });
      from = comment.to;
    }
  } else {
    for (const comment of amdpQuoteComments(input.read(body.from, body.to), body.from)) {
      ranges.push({ from, to: comment.from });
      from = comment.to;
    }
  }
  ranges.push({ from, to: body.to });
  return ranges.filter((range) => range.from < range.to);
}

/** A parse wrapper that parses EXEC SQL bodies and AMDP SQLScript bodies with `sql`. */
function sqlInside(sql: Parser) {
  return parseMixed((node, input) => {
    const body = sqlBody(node, input);
    const overlay = body ? withoutComments(node.node, body, input) : [];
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
