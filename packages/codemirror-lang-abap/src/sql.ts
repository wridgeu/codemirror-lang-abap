import { type Language, LanguageSupport, type LRLanguage } from '@codemirror/language';
import { type Input, parseMixed, type Parser, type SyntaxNode } from '@lezer/common';
import type { LRParser } from '@lezer/lr';

import { lineStart, type Span, sqlBody } from './blocks.ts';
import { abap, type AbapConfig, abapLanguage } from './index.ts';
import { fastCopyParser } from './nodes.ts';

/**
 * `body` without the ABAP comments in it: in SQL, their `"` would open a quoted name. The blanks
 * before a comment stay ABAP too: CodeMirror comments a line out in the language it starts in.
 */
function withoutComments(block: SyntaxNode, body: Span, input: Input): Span[] {
  const ranges: Span[] = [];
  let { from } = body;
  for (const comment of block.getChildren('LineComment')) {
    // A comment may also stand between ENDEXEC and its period.
    ranges.push({ from, to: Math.min(lineStart(comment, input), body.to) });
    from = comment.to;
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
  const language: LRLanguage = abapLanguage.configure({ wrap: sqlInside(sqlLanguage.parser) });
  (language as { parser: LRParser }).parser = fastCopyParser(language.parser);
  return new LanguageSupport(language, [
    abap(config).support,
    sql instanceof LanguageSupport ? sql.support : [],
  ]);
}
