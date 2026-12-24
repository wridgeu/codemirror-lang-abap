import { type Language, LanguageSupport, type LRLanguage } from '@codemirror/language';
import { type Input, parseMixed, type Parser, type SyntaxNodeRef } from '@lezer/common';
import type { LRParser } from '@lezer/lr';

import { abap, type AbapConfig, abapLanguage } from './index.ts';
import { fastCopyParser } from './nodes.ts';

/** The ranges of native SQL in an EXEC SQL block: its body without ABAP comment lines. */
function execSqlRanges(node: SyntaxNodeRef, input: Input): { from: number; to: number }[] {
  const ranges = [];
  // The body runs from the end of `EXEC SQL.` to ENDEXEC, or to the end of an unclosed block.
  let from = node.node.firstChild?.to ?? node.to;
  for (let child = node.node.firstChild?.nextSibling; child; child = child.nextSibling) {
    // ABAP comments (`"` and `*` lines) are no SQL: `"` would open an SQL quoted name.
    if (child.name === 'LineComment' || child.name === 'ENDEXEC') {
      // CodeMirror chooses the line comment token at column one. Keep indentation
      // before ABAP comments and the closing delimiter outside the SQL overlay.
      const gapStart = child.prevSibling?.to ?? from;
      const gap = input.read(gapStart, child.from);
      const newline = gap.lastIndexOf('\n');
      const to = newline < 0 ? child.from : gapStart + newline + 1;
      if (to > from) {
        ranges.push({ from, to });
      }
      from = child.name === 'ENDEXEC' ? node.to : child.to;
    }
  }
  if (from < node.to) ranges.push({ from, to: node.to });
  return ranges;
}

/** Include blank body lines, but leave a trailing header comment in ABAP. */
function sqlScriptRange(node: SyntaxNodeRef, input: Input): { from: number; to: number }[] {
  const header = node.node.firstChild;
  if (!header) return [];
  const script = node.node.getChild('SqlScript');
  // Older parser releases only identify AMDP methods with a nonempty body.
  if (!script && !header.firstChild?.type.is('AmdpMethod')) return [];
  const to = script?.to ?? node.node.getChild('ENDMETHOD')?.from ?? node.to;
  const gap = input.read(header.to, script?.from ?? to);
  const newline = gap.indexOf('\n');
  if (!script && newline < 0) return [];
  const from = header.to + newline + 1;
  return from < to ? [{ from, to }] : [];
}

/** A parse wrapper that parses EXEC SQL bodies and AMDP SQLScript bodies with `sql`. */
function sqlInside(sql: Parser) {
  return parseMixed((node, input) => {
    if (node.name !== 'ExecSqlBlock' && node.name !== 'MethodBlock') return null;
    const overlay =
      node.name === 'MethodBlock' ? sqlScriptRange(node, input) : execSqlRanges(node, input);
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
