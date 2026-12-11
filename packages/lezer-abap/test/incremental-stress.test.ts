import assert from 'node:assert/strict';
import { it } from 'node:test';

import { TreeFragment, type Tree } from '@lezer/common';

import { parser } from '../src/index.ts';

// Chained random edits on documents where line-start CASE / WHEN / ELSE depend on text far before
// them (an SQL statement, an open CASE expression) and where edits break block structure, so
// error recovery runs. Each incremental reparse must equal a fresh parse.

const method = (i: number) => `  METHOD m${i}.
    " note. with 'quote
* star comment. SELECT
    SELECT a, b,
      CASE WHEN a = 'x.y' THEN 1
      WHEN b = 2 THEN |t.{ c }|
      ELSE 3 END AS z
      FROM t INTO TABLE @DATA(r).
    IF r IS INITIAL.
      x = 1
      CASE y.
        WHEN 1. z = \`a.b\`.
        WHEN OTHERS.
      ENDCASE.
    ENDIF.
    LOOP AT r INTO DATA(s).
      AT FIRST.
      ENDAT.
    ENDLOOP.
  ENDMETHOD.
`;
const SQL_CASE = '  CASE WHEN a = 1 THEN 1\n  ELSE 2 END,\n';
const DOCS = [
  `SELECT a,\n${SQL_CASE.repeat(120)} FROM t INTO TABLE @r.\nIF x = 1.\nCASE y.\nWHEN 2.\nENDCASE.\nENDIF.\n`,
  `LOOP AT t INTO s.\n  x = 1\n${'  CASE y.\n  WHEN 1.\n  ELSE.\n  ENDCASE.\n'.repeat(60)}ENDLOOP.\nSELECT * FROM t INTO @s.\n${SQL_CASE.repeat(60)}ENDSELECT.\n`,
  `CLASS c IMPLEMENTATION.\n${Array.from({ length: 25 }, (_, i) => method(i)).join('')}ENDCLASS.\n`,
  // Nested CASE expressions, groups across lines, comments in a structure, SQL CASE in UPDATE.
  `IF z = 1.\n  x = y CASE a\n${'    WHEN 1 THEN CASE b\n      WHEN 2 THEN 3\n      ELSE 4 END\n'.repeat(40)}    ELSE 5 END.\n  FIND a IN b IGNORING CASE\n  CASE c.\n    WHEN 1.\n  ENDCASE.\nENDIF.\n`,
  `IF z = 1.\n  x = COND #(\n${'    WHEN a = 1 THEN 1\n    ELSE 2\n'.repeat(60)}  ).\n  y = VALUE #(\n${'    ( a = 1 b = 2 )\n'.repeat(40)}  ).\nENDIF.\n`,
  `IF z = 1.\n  TYPES: BEGIN OF ty,\n${`    a TYPE i,\n* ${'c'.repeat(40)}\n    b TYPE string,\n`.repeat(40)}  END OF ty.\n  LOOP AT lt INTO ls.\n    AT FIRST.\n      x = 1.\n    ENDAT.\n  ENDLOOP.\nENDIF.\n`,
  `METHOD m.\n  UPDATE ztab SET a = CASE\n${'    WHEN x = 1 THEN 2\n    ELSE 3\n'.repeat(30)}  END WHERE k = 1.\n  TRY.\n    IF a = 1.\n      CASE b.\n        WHEN 1.\n          DELETE FROM t WHERE c = CASE d\n${'            WHEN 1 THEN 2\n'.repeat(30)}          END.\n      ENDCASE.\n    ELSE.\n      x = 1.\n    ENDIF.\n  CATCH cx_root.\n  ENDTRY.\nENDMETHOD.\n`,
];
const INSERTS = [
  '.',
  'CASE ',
  'END ',
  "'",
  '"',
  '\n',
  '\nWHEN ',
  'x',
  'SELECT ',
  '\n* c\n',
  '',
  '',
  '\nELSE ',
  '\nENDIF.\n',
  '\nENDCASE.\n',
  'BEGIN OF ',
  'END OF ',
  '##NO_TEXT ',
  '(',
  ')',
  '|',
];
// Deleted whole: periods, quotes, template bars, comment lines, SQL and CASE words, line breaks.
const TARGETS = [
  /\./gu,
  /'/gu,
  /"/gu,
  /`/gu,
  /\|/gu,
  /\n\*[^\n]*/gu,
  /\bSELECT\b/giu,
  /\bEND\b/giu,
  /\bCASE\b/giu,
  /\bWHEN\b/giu,
  /\bELSE\b/giu,
  /\n/gu,
];

interface Edit {
  from: number;
  to: number;
  insert: string;
}

/** A random edit of `doc`: an insert over up to 7 characters, or a deleted target after a point. */
function randomEdit(doc: string, random: (n: number) => number): Edit {
  const from = random(doc.length);
  const edit = {
    from,
    to: Math.min(doc.length, from + random(8)),
    insert: INSERTS[random(INSERTS.length)]!,
  };
  if (random(3) > 0) return edit;
  const target = TARGETS[random(TARGETS.length)]!;
  target.lastIndex = from;
  const match = target.exec(doc);
  return match ? { from: match.index, to: match.index + match[0].length, insert: '' } : edit;
}

/** The number of edits in `steps` chained edits of `doc` whose incremental reparse differs. */
function mismatches(p: typeof parser, doc: string, seed: number, steps: number) {
  let state = seed;
  const random = (n: number) => (state = (state * 1103515245 + 12345) & 0x7fffffff) % n;
  let text = doc;
  let tree: Tree = p.parse(text);
  let bad = 0;
  for (let k = 0; k < steps; k++) {
    const { from, to, insert } = randomEdit(text, random);
    text = text.slice(0, from) + insert + text.slice(to);
    const change = { fromA: from, toA: to, fromB: from, toB: from + insert.length };
    tree = p.parse(text, TreeFragment.applyChanges(TreeFragment.addTree(tree), [change]));
    const fresh = p.parse(text);
    // Go on from the incremental tree, whose reused nodes the next edit's fragments hold.
    if (tree.toString() !== fresh.toString()) {
      bad++;
      tree = fresh;
    }
  }
  return bad;
}

// Small buffers make repeat and statement nodes reusable trees (CodeMirror's buffer is 1024 too,
// but statements in long runs still end up as trees), which exposes more reuse decisions.
const PARSERS = [parser, parser.configure({ bufferLength: 128 })];

it('reparses chained random edits into the same trees as fresh parses', () => {
  let bad = 0;
  for (const p of PARSERS) {
    for (const doc of DOCS)
      for (let seed = 1; seed <= 6; seed++) bad += mismatches(p, doc, seed, 40);
  }
  assert.equal(bad, 0);
});

/** Asserts that `edit` of `doc` reparses incrementally as a fresh parse does. */
function assertEditMatches(p: typeof parser, doc: string, edit: Edit) {
  const tree = p.parse(doc);
  const next = doc.slice(0, edit.from) + edit.insert + doc.slice(edit.to);
  const change = {
    fromA: edit.from,
    toA: edit.to,
    fromB: edit.from,
    toB: edit.from + edit.insert.length,
  };
  const fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree), [change]);
  assert.equal(p.parse(next, fragments).toString(), p.parse(next).toString());
}

it('reparses edits at reuse boundaries as fresh parses do', () => {
  const small = PARSERS[1]!;
  // Deleting `(` of a long COND #( ... ELSE ... ): group runs must not join the statement run.
  const cond = `IF z = 1.\n  x = COND #(\n${'  a = 1\n'.repeat(200)}  ELSE 2\n${'  a = 1\n'.repeat(200)}).\nENDIF.\n`;
  assertEditMatches(small, cond, {
    from: cond.indexOf('('),
    to: cond.indexOf('(') + 1,
    insert: '',
  });
  // Commenting out a line between `.` and a line-start ELSE more than 25 characters on.
  const sql = `SELECT * FROM t INTO @s.\n${'  CASE WHEN a = 1 THEN 1\n  ELSE 2 END,\n'.repeat(41)}ENDSELECT.\n`;
  assertEditMatches(parser, sql, {
    from: sql.indexOf('CASE'),
    to: sql.indexOf('CASE'),
    insert: '"',
  });
  // Deleting `).` before a statement that starts with WHEN.
  const when = `IF z = 1.\n  y = VALUE #(\n${'    ( a = 1 b = 2 )\n'.repeat(10)}  ).\nWHEN a = 1\n${'  ( a = 1 b = 2 )\n'.repeat(20)}.\nENDIF.\n`;
  assertEditMatches(small, when, {
    from: when.indexOf(').'),
    to: when.indexOf(').') + 2,
    insert: '',
  });
  // Editing the block keyword after a long comment line that ends the statement before it.
  const types = `IF z = 1.\n  TYPES: BEGIN OF ty,\n${'    a TYPE i,\n'.repeat(60)}* ${'c'.repeat(40)}\nELSE\n    b TYPE string,\n  END OF ty.\nENDIF.\n`;
  const at = types.indexOf('ELSE') + 2;
  assertEditMatches(small, types, { from: at, to: at, insert: '(' });
});
