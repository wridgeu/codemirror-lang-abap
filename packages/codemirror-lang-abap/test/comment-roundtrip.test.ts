import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';

import { toggleComment } from '@codemirror/commands';
import { sql } from '@codemirror/lang-sql';
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, type Transaction } from '@codemirror/state';
import { type EditorView, keymap } from '@codemirror/view';
import { abap } from 'codemirror-lang-abap';
import { abapWithSql } from 'codemirror-lang-abap/sql';
import * as fc from 'fast-check';

import { parsed } from './parsed.ts';

const AMDP = 'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.';
const blocks = [
  [AMDP, 'ENDMETHOD.'],
  ['EXEC SQL.', 'ENDEXEC.'],
  // SQL and ABAP on the lines around the body.
  ['x = 1. EXEC SQL. SELECT 1', 'ENDEXEC. WRITE x.'],
  // A star before any line of the header takes the body out of SQL.
  ['METHOD m\n  BY DATABASE PROCEDURE\n  FOR HDB LANGUAGE SQLSCRIPT.', 'ENDMETHOD.'],
  ['EXEC\n  SQL.', 'ENDEXEC.'],
] as const;

function press(state: EditorState) {
  const run = state
    .facet(keymap)
    .flat()
    .find((b) => b.key === 'Mod-/')?.run;
  assert.ok(run);
  let current = state;
  const view = {
    get state() {
      return current;
    },
    dispatch: (tr: Transaction) => {
      current = tr.state;
    },
  } as unknown as EditorView;
  if (!run(view)) toggleComment(view);
  return current;
}

/** The numbers in order, those in a row together. */
function runsOf(numbers: ReadonlySet<number>): number[][] {
  const runs: number[][] = [];
  for (const n of [...numbers].toSorted((a, b) => a - b)) {
    if (numbers.has(n - 1)) runs.at(-1)!.push(n);
    else runs.push([n]);
  }
  return runs;
}

/**
 * `doc` with the lines of these numbers selected, those in a row as one range: from somewhere in the
 * first one, by `offset`, to the end of the last, or backwards.
 */
function selecting(doc: string, numbers: ReadonlySet<number>, mounted: boolean, offset = 0) {
  const several = EditorState.allowMultipleSelections.of(true);
  const state = parsed(doc, [mounted ? abapWithSql(sql()) : abap(), several]);
  const ranges = runsOf(numbers).map((run) => {
    const { from, length } = state.doc.line(run[0]!);
    const ends = [from + (offset % (length + 1)), state.doc.line(run.at(-1)!).to] as const;
    return offset % 2 ? EditorSelection.range(ends[1], ends[0]) : EditorSelection.range(...ends);
  });
  return state.update({ selection: EditorSelection.create(ranges) }).state;
}

/** A key gives up on a parse that takes too long: on a busy machine none does here. */
const stopClock = (t: TestContext) => t.mock.timers.enable({ apis: ['Date'] });

it('comments each selected line in its language and takes the comments away again', (t) => {
  stopClock(t);
  // What Mod-/ makes of the lines with a `|`: the comment before it is new.
  for (const exec of [
    // A line of SQL that starts with an operator, a wildcard, a name or the end of a comment.
    'EXEC SQL.\nSELECT price\n-- |* 2 AS total\nFROM t\nENDEXEC.',
    'EXEC SQL.\nSELECT price\n-- |*factor AS total\nFROM t\nENDEXEC.',
    'EXEC SQL.\nSELECT price\n-- |* "factor" AS total\nFROM t\nENDEXEC.',
    'EXEC SQL.\nSELECT\n-- |*  \nFROM t\nENDEXEC.',
    'EXEC SQL.\nSELECT\n-- |"ID"\nFROM t\nENDEXEC.',
    'EXEC SQL.\n/* note\n-- |*/\nSELECT 1\nENDEXEC.',
    'EXEC SQL.\n-- |*/\n*ENDEXEC.',
    // ABAP comments between SQL, one that has a comment before it too.
    'EXEC SQL.\n-- |" names\n-- |"ID"\nFROM t\nENDEXEC.',
    'EXEC SQL.\n-- |SELECT 1\n-- |" note\n-- |*" old\n-- |FROM t\nENDEXEC.',
    // The end of the block, with and without its period, commented before, and what follows.
    'EXEC SQL.\nSELECT\n-- |  1\n*|  ENDEXEC.',
    'EXEC SQL.\nSELECT\n-- |*\n-- |" note\n*|ENDEXEC.\n*|WRITE x.\n*|* note',
    'EXEC SQL.\nSELECT 1\n*|ENDEXEC\n*|* note',
    'x = 1. EXEC SQL. SELECT 1\n-- |FROM t\n*|ENDEXEC. WRITE x.',
    'EXEC SQL.\nSELECT\n-- |*\n-- |FROM t\n-- |*ENDEXEC.\n-- |*WRITE x.',
    // Its header: the SQL below is ABAP then.
    '*|EXEC SQL.\nSELECT 1\n*|ENDEXEC.',
    '*|EXEC SQL.\n*|SELECT\n*|*\n*|" note\n*|ENDEXEC.',
    // A word that keeps the lines around it from being a header.
    'EXEC\n*|old\n  SQL.\nSELECT 1\nENDEXEC.',
    // Several selections.
    'EXEC SQL.\nSELECT\n-- |*\nFROM t\nENDEXEC.\n*|* note',
    '*|" note\nEXEC SQL.\nSELECT\n-- |"ID"\nENDEXEC.\n*|WRITE x.',
    '*|EXEC SQL.\n*|SELECT 1\nENDEXEC.\nEXEC SQL.\n-- |SELECT 2\nENDEXEC.',
    'EXEC SQL.\nSELECT 1\n*|ENDEXEC.\nEXEC SQL.\n-- |SELECT 2\nENDEXEC.\n*|WRITE x.',
    // A cursor alone on a blank line selects it.
    '*|\nEXEC SQL.\nSELECT 1\n-- |FROM t\nENDEXEC.\n*|  ',
    // A comment that would hide the start of the block without its star.
    '*|* note\nEXEC\n  SQL.\n-- |* FROM t\nENDEXEC.',
    '*|*EXEC SQL.\nx = 1;\nEXEC SQL.\n-- |* 2\nENDEXEC.',
    // With its end commented, the macro holds the block below.
    'DEFINE d.\n  x = &1.\n*|END-OF-DEFINITION.\nEXEC SQL.\n-- |SELECT 1\nENDEXEC.',
  ]) {
    const amdp = exec.replaceAll(/EXEC\s+SQL\./gu, AMDP).replaceAll('ENDEXEC', 'ENDMETHOD');
    for (const [text, mounted] of [exec, amdp].flatMap((x) => [
      [x, false] as const,
      [x, true] as const,
    ])) {
      const before = text.replaceAll(/^(?:\*|-- )\|/gmu, '');
      const marked = text.split('\n').flatMap((line, i) => (line.includes('|') ? [i + 1] : []));
      const once = press(selecting(before, new Set(marked), mounted));
      assert.equal(once.doc.toString(), text.replaceAll('|', ''));
      assert.equal(press(once).doc.toString(), before);
    }
  }
});

/** A line of a made-up document, and if it is SQL the numbers of the lines of its block's header. */
interface Row {
  text: string;
  header?: number[];
}

/** The lines of a document of ABAP lines and SQL blocks. */
function rowsOf(parts: (string | [block: (typeof blocks)[number], body: string[]])[]) {
  const rows: Row[] = [];
  for (const part of parts) {
    if (typeof part === 'string') rows.push({ text: part });
    else {
      const [[opener, closer], body] = part;
      const opening = opener.split('\n');
      const header = opening.map((_, i) => rows.length + i + 1);
      rows.push(...opening.map((text) => ({ text })));
      rows.push(...body.map((text) => ({ text, header })), { text: closer });
    }
  }
  return rows;
}

it('comments and restores any lines of any document, also after a fresh parse', (t) => {
  stopClock(t);
  const comments = new Set(['" note', '* note', '-- note']);
  const sqlLine = fc.constantFrom(
    '* FROM t;',
    '* 2 AS subtotal',
    '*',
    '*/',
    '/* note',
    ', b',
    'FROM t;',
    '  WHERE id = 1;',
    'price / 2',
    '   SELECT 1',
    "SELECT 'ä'",
    '"ID"',
    '" note',
    '-- note',
    '  ',
  );
  const abapLine = fc.constantFrom('WRITE x.', '  x = 1.', '* note', '" note', '  ');
  const block = fc.tuple(fc.constantFrom(...blocks), fc.array(sqlLine, { maxLength: 5 }));
  const cases = fc.record({
    rows: fc.array(fc.oneof(abapLine, block), { minLength: 1, maxLength: 4 }).map(rowsOf),
    picks: fc.array(fc.nat(), { minLength: 1, maxLength: 6 }),
    offset: fc.nat(),
    mounted: fc.boolean(),
  });
  fc.assert(
    fc.property(cases, ({ rows, picks, offset, mounted }) => {
      const numbers = new Set(picks.map((n) => 1 + (n % rows.length)));
      const hasText = (n: number) => /\S/u.test(rows[n - 1]!.text);
      const runs = runsOf(numbers);
      // Of a range of blank lines only, toggleComment comments just a single one.
      fc.pre(runs.every((run) => run.length === 1 || run.some(hasText)));
      const chosen = new Set(runs.flatMap((run) => (run.length === 1 ? run : run.filter(hasText))));
      // Lines that are all commented lose their comments first, and all blank ones get a `"`.
      fc.pre([...chosen].some((n) => !comments.has(rows[n - 1]!.text)));
      fc.pre([...chosen].some((n) => hasText(n) || rows[n - 1]!.header));
      const doc = rows.map(({ text }) => text).join('\n');
      const once = press(selecting(doc, numbers, mounted, offset));
      for (const [i, { text, header }] of rows.entries()) {
        // toggleComment puts the comment of a mounted language after the blanks the lines share.
        const line = once.doc.line(i + 1).text.replace(/^( +)-- /u, '-- $1');
        const isSql = header && !header.some((n) => numbers.has(n));
        const commented = (isSql ? '-- ' : '*') + text;
        assert.equal(line, chosen.has(i + 1) ? commented : text);
      }
      assert.equal(press(once).doc.toString(), doc);
      const fresh = selecting(once.doc.toString(), numbers, mounted);
      assert.equal(press(fresh).doc.toString(), doc);
    }),
    { numRuns: 2500, seed: 137 },
  );
});

it('comments a blank line of SQL as SQL, also where the closer is still missing', (t) => {
  stopClock(t);
  for (const [header, closer] of blocks) {
    for (const mounted of [false, true]) {
      for (const after of [`\nSELECT 2;\n${closer}`, `\n${closer}`, '']) {
        const before = `${header}\nSELECT 1;\n`;
        const blank = new Set([before.split('\n').length]);
        const once = press(selecting(before + after, blank, mounted));
        // `" ` would open a name here, and the text up to the next quote be part of it.
        assert.equal(once.doc.toString(), `${before}-- ${after}`);
        assert.equal(press(once).doc.toString(), before + after);
      }
    }
  }
});

it('comments embedded SQL as SQL where the editor has not parsed that far', (t) => {
  stopClock(t);
  const lines = 'WRITE x.\n'.repeat(400);
  for (const support of [abap(), abapWithSql(sql())]) {
    // CodeMirror's toggleComment takes over for the second line, if it is mounted.
    for (const line of ['* 2', 'b']) {
      const state = EditorState.create({
        doc: `${lines}EXEC SQL.\n${line}\nENDEXEC.`,
        selection: { anchor: lines.length + 'EXEC SQL.\n'.length },
        extensions: support,
      });
      assert.ok(syntaxTree(state).length < state.doc.length);
      assert.equal(press(state).sliceDoc(lines.length), `EXEC SQL.\n-- ${line}\nENDEXEC.`);
    }
  }
});
