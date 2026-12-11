import { type Language, LanguageSupport, type LRLanguage } from '@codemirror/language';
import { parseMixed, type Parser, type SyntaxNodeRef } from '@lezer/common';

import { abap, abapLanguage } from './index.ts';

/** The ranges of native SQL in an EXEC SQL block: its body without ABAP comment lines. */
function execSqlRanges(node: SyntaxNodeRef): { from: number; to: number }[] {
  const ranges = [];
  // The body runs from the end of `EXEC SQL.` to ENDEXEC, or to the end of an unclosed block.
  let from = node.node.firstChild?.to ?? node.to;
  for (let child = node.node.firstChild?.nextSibling; child; child = child.nextSibling) {
    // ABAP comments (`"` and `*` lines) are no SQL: `"` would open an SQL quoted name.
    if (child.name === 'LineComment' || child.name === 'ENDEXEC') {
      if (child.from > from) ranges.push({ from, to: child.from });
      from = child.name === 'ENDEXEC' ? node.to : child.to;
    }
  }
  if (from < node.to) ranges.push({ from, to: node.to });
  return ranges;
}

/** A parse wrapper that parses EXEC SQL bodies and AMDP SQLScript bodies with `sql`. */
function sqlInside(sql: Parser) {
  return parseMixed((node) => {
    if (node.name === 'SqlScript') return { parser: sql };
    if (node.name !== 'ExecSqlBlock') return null;
    const overlay = execSqlRanges(node);
    return overlay.length ? { parser: sql, overlay } : null;
  });
}

/**
 * ABAP with native SQL: EXEC SQL ... ENDEXEC bodies and AMDP method bodies (`METHOD m BY
 * DATABASE PROCEDURE ...`) are parsed, highlighted and completed as `sql`, such as
 * `sql({ dialect: PLSQL })` from @codemirror/lang-sql. The rest is `abap()`.
 */
export function abapWithSql(sql: LanguageSupport | Language): LanguageSupport {
  const sqlLanguage = sql instanceof LanguageSupport ? sql.language : sql;
  const language: LRLanguage = abapLanguage.configure({ wrap: sqlInside(sqlLanguage.parser) });
  return new LanguageSupport(language, [
    abap().support,
    sql instanceof LanguageSupport ? sql.support : [],
  ]);
}
