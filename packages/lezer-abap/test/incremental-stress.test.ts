import assert from 'node:assert/strict';
import { it } from 'node:test';

import { TreeFragment, type Tree } from '@lezer/common';

import { parser } from '../src/index.ts';
import { lineInput, shape } from './shape.ts';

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
// Branches and nested blocks in methods and forms, where edits leave blocks open or branches stray.
const branches = (i: number) =>
  `  METHOD m${i}.\n    TRY.\n      IF a = ${i}.\n        CASE b.\n          WHEN 1.\n            LOOP AT t INTO s.\n            ENDLOOP.\n          WHEN OTHERS.\n        ENDCASE.\n      ELSEIF b = 2.\n      ELSE.\n      ENDIF.\n    CATCH cx_root.\n    CLEANUP.\n    ENDTRY.\n  ENDMETHOD.\n`;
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
  // AMDP methods (SQLScript bodies) between ABAP methods.
  `CLASS c IMPLEMENTATION.\n${'  METHOD a BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.\n    IF 1 = 1 THEN\n      et = SELECT * FROM "/BIC/AZ";\n    END IF;\n  ENDMETHOD.\n  METHOD b.\n    IF x = 1.\n    ENDIF.\n  ENDMETHOD.\n'.repeat(12)}ENDCLASS.\n`,
  `CLASS c DEFINITION.\n  PUBLIC SECTION.\n    METHODS m.\nENDCLASS.\nCLASS c IMPLEMENTATION.\n${Array.from({ length: 15 }, (_, i) => branches(i)).join('')}ENDCLASS.\n${'FORM f.\n  DO.\n    IF x = 1.\n    ENDIF.\n  ENDDO.\nENDFORM.\n'.repeat(8)}`,
  // Dynpro flow logic, where MODULE calls a module.
  `PROCESS BEFORE OUTPUT.\n  MODULE status.\n${'  LOOP AT itab.\n    MODULE y.\n  ENDLOOP.\n  CHAIN.\n    FIELD a MODULE b ON CHAIN-REQUEST.\n  ENDCHAIN.\n'.repeat(20)}PROCESS AFTER INPUT.\n  MODULE user_command.\n`,
  // Statements read as one run of tokens: in a structure, a macro body and native SQL.
  `DATA BEGIN OF s.\n${'  DATA data TYPE type.\n  DATA type TYPE value.\n'.repeat(15)}DATA END OF s.\nDEFINE m.\n${'  data type type i.\n  sort &1 by name type.\n'.repeat(15)}END-OF-DEFINITION.\nEXEC SQL.\n${'  open c for select a, name from t where type = 1.\n'.repeat(15)}ENDEXEC.\n`,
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
  '[',
  ']',
  '{',
  '}',
  '|',
  ' BY DATABASE FUNCTION',
  '\n  ENDMETHOD.\n',
  '\n  METHOD x.\n',
  '\nCATCH ',
  '\nFORM f.\n',
  '\nPROCESS AFTER INPUT.\n',
  '\nLOOP AT t INTO s.\n',
  '\nENDLOOP.\n',
  '\nIF a.\n',
  '\nDEFINE m.\n',
  '\nEXEC SQL.\n',
  '\n|{ a }| ',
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
  /\bDATABASE\b/giu,
  /\bENDMETHOD\b/giu,
  /\bEND(?:IF|CASE|LOOP|TRY)\b/giu,
  /\bPROCESS\b/giu,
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
  let state = seed >>> 0;
  const random = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x100000000) * n);
  };
  let text = doc;
  let tree: Tree = p.parse(text);
  let bad = 0;
  for (let k = 0; k < steps; k++) {
    const { from, to, insert } = randomEdit(text, random);
    text = text.slice(0, from) + insert + text.slice(to);
    const change = { fromA: from, toA: to, fromB: from, toB: from + insert.length };
    tree = p.parse(
      lineInput(text),
      TreeFragment.applyChanges(TreeFragment.addTree(tree), [change]),
    );
    const fresh = p.parse(text);
    // Go on from the incremental tree, whose reused nodes the next edit's fragments hold.
    if (shape(tree) !== shape(fresh)) {
      bad++;
      tree = fresh;
    }
  }
  return bad;
}

// Small buffers make repeat and statement nodes reusable trees (CodeMirror's buffer is 1024 too,
// but statements in long runs, and nodes built around reused ones, still end up as trees), which
// exposes more reuse decisions.
const PARSERS = [parser, parser.configure({ bufferLength: 128 })];
const TINY = parser.configure({ bufferLength: 8 });

// One test per buffer length and seed, so each runs and reports on its own (--test-name-pattern).
for (const [buffer, p] of [
  ['default', PARSERS[0]!],
  ['128', PARSERS[1]!],
  ['8', TINY],
] as const) {
  for (let seed = 1; seed <= 4; seed++) {
    it(`reparses chained random edits into the same trees as fresh parses (buffer ${buffer}, seed ${seed})`, () => {
      for (const doc of DOCS) assert.equal(mismatches(p, doc, seed, 40), 0);
    });
  }
}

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
  assert.equal(shape(p.parse(next, fragments)), shape(p.parse(next)));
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
  // Un-commenting a `*` line: the change ends at the start of a line that now reads as code.
  const star = `METHOD m.\n* a. SELECT b\n* ${'-'.repeat(30)}\nIF x = 1\n  CASE y.\n${'    WHEN 1. z = 1.\n'.repeat(20)}  ENDCASE.\nENDIF.\n${'WRITE x.\n'.repeat(20)}ENDMETHOD.\n`;
  assertEditMatches(small, star, {
    from: star.indexOf('*'),
    to: star.indexOf('*') + 1,
    insert: '',
  });
  // A reused LOOP header inside a LOOP: the block it opens must stay open for AT FIRST.
  const where = Array.from({ length: 40 }, (_, i) => `f${i} = ${i}`).join(' AND ');
  const loops = `LOOP AT t INTO s.\n  LOOP AT t2 INTO s2 WHERE ${where}.\n    a = 1.\n    b = 2.\n    c = 3.\n    x = 1.\n  ENDLOOP.\n  AT FIRST.\n  ENDAT.\nENDLOOP.\n`;
  const x = loops.indexOf('x = 1');
  assertEditMatches(small, loops, { from: x, to: x + 1, insert: 'y' });
  // A period typed after a hyphenated event word that a chain ran into.
  const event = `DATA:\n${'  a TYPE i,\n'.repeat(400)}* ${'c'.repeat(40)}\nEND-OF-SELECTION\n  b TYPE i.`;
  const end = event.indexOf('\n  b');
  assertEditMatches(parser, event, { from: end, to: end, insert: '.' });
  // Opening a CASE far above a WHEN in an IF: the IF's context differs below the LOOP.
  const lines = '          y = 1.\n'.repeat(40);
  const stray = `METHOD m.\n  CASX x.\n    WHEN 1.\n      LOOP AT t INTO s.\n        IF a = 1.\n${lines}    WHEN 2.\n${lines}        ENDIF.\n      ENDLOOP.\n  ENDCASE.\nENDMETHOD.\n`;
  const casx = stray.indexOf('CASX') + 3;
  assertEditMatches(small, stray, { from: casx, to: casx + 1, insert: 'E' });
  // Turning flow logic into ABAP far above a MODULE in a LOOP.
  const flow = `PROCESS BEFORE OUTPUT.\n  LOOP AT itab.\n${lines}    MODULE y.\n${lines}  ENDLOOP.\n`;
  assertEditMatches(small, flow, { from: 6, to: 7, insert: 'X' });
  // A typo in DEFINITION behind a comment: CLASS ends the open structure only as a class header,
  // and Lezer records that look-ahead behind the comment, not on the structure.
  const header = `TYPES: BEGIN OF s,\n${'  a TYPE i,\n'.repeat(300)}.\n" ${'c'.repeat(40)}\nCLASS zcl_a_rather_long_class_name DEFINITION.\nENDCLASS.\n`;
  const t = header.indexOf('DEFINITION') + 6;
  assertEditMatches(small, header, { from: t, to: t + 1, insert: '' });
  // An unclosed bracket typed before statements: their periods are errors inside it, and a node
  // reused before one ends where recovery reads the period otherwise.
  const open = `METHOD m.\n  x = 1.\n  DATA a TYPE string.\n  DATA b TYPE string.\n  y = 'abc'.\nENDMETHOD.\n`;
  const typed = open.indexOf('x = 1');
  assertEditMatches(TINY, open, {
    from: typed,
    to: typed,
    insert: 'f( g(\n',
  });
  // An unclosed `[` typed before periods (a fuzz find, and what is left of it minimized): error
  // recovery read the periods one way with a statement reused behind them, another way without.
  // A period now ends the bracket, and no recovery runs.
  const found =
    'ENDEXEC.\n  S a,\n  CASE WHEN b = 1 THEN 2\n  ELSE 3 END AS c FROM t INTO TABLE @r.\n  !nals-comp = lo->m( )->n( zcl=>c ).O 3 TIMES. TYPES: BEGIN OF ty,\ty = COND #(\n  \n* star commentENDDO.AT NEW f(F ty.\t';
  assertEditMatches(TINY, found, { from: 28, to: 30, insert: 'M-[' });
  assertEditMatches(TINY, 'CASE b \n.\nomplo->m( )->n( zcl=>c ).O 3 TTYP', {
    from: 5,
    to: 7,
    insert: 'M-[',
  });
  // The same with an embedded expression left open, and with a bracket closed that was open.
  const template = `METHOD m.\n  x = a.\n${'  DATA b TYPE string.\n'.repeat(6)}ENDMETHOD.\n`;
  const a = template.indexOf('a.');
  assertEditMatches(TINY, template, { from: a, to: a, insert: '|{ ' });
  const closed = template.replace('x = a.', 'x = f( g[ a.');
  const g = closed.indexOf('a.') + 1;
  assertEditMatches(TINY, closed, { from: g, to: g, insert: ' ] )' });
});

it('parses string templates nested beyond any recursion depth', () => {
  const deep = `x = ${'|{ '.repeat(20_000)}\nWHEN a`;
  assert.equal(parser.parse(deep).length, deep.length);
  assertEditMatches(parser, deep, { from: 10_000, to: 10_000, insert: 'a' });
});

it('parses blocks nested beyond the parse stack, also incrementally, into trees that iterate', () => {
  // Nested CASE / WHEN beyond Lezer's stack cut built a buffer of misaligned entries.
  const cases = `${'CASE a.\nWHEN 1.\n'.repeat(1500)}${'ENDCASE.\n'.repeat(1500)}`;
  let count = 0;
  parser.parse(cases).iterate({ enter: () => void count++ });
  assert.ok(count > 3000);
  const ifs = `${'IF a = 1.\n'.repeat(5000)}  x = 1.\n${'ENDIF.\n'.repeat(5000)}`;
  for (const at of [ifs.indexOf('\n', 15_000), ifs.indexOf('ENDIF', 60_000)]) {
    assertEditMatches(parser, ifs, { from: at, to: at + 1, insert: '' });
  }
});

it('recovers outer delimiters consistently when an inner closer is deleted', () => {
  for (const expression of ['|{ foo( a ) }|', 'fn( a[ 1 ] )', '|{ a[ 1 ] }| + |{ b }|']) {
    const doc = `METHOD m.\n${'WRITE x.\n'.repeat(10)}x = ${expression}.\ny = 1.\nENDMETHOD.`;
    const from = doc.indexOf(expression.includes('[') ? ']' : ')');
    assertEditMatches(TINY, doc, { from, to: from + 1, insert: '' });
  }
});
