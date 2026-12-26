import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PLSQL, sql } from '@codemirror/lang-sql';
import { getIndentation } from '@codemirror/language';
import { EditorState, type Extension, Transaction } from '@codemirror/state';
import { abapWithSql } from 'codemirror-lang-abap/sql';

import { abap, prettyPrint, type PrettyPrintOptions } from '../src/index.ts';
import { parsed } from './parsed.ts';

/** The document after running prettyPrint on `doc`. */
function pretty(doc: string, options?: PrettyPrintOptions, extensions: Extension = abap()): string {
  let state = EditorState.create({ doc, extensions });
  const ran = prettyPrint(options)({
    state,
    dispatch: (tr: Transaction) => {
      state = tr.state;
    },
  });
  assert.ok(ran);
  return state.doc.toString();
}

const source = [
  'class lcl definition.',
  'public section.',
  'methods run.',
  'endclass.',
  'class lcl implementation.',
  'method run.',
  '* Star comment: if x.',
  "data(lv_if) = 'if endif'. \" if comment",
  'if lv_if eq `x` and abap_true = me->if ##needed.',
  'write: / |if { lv_if } endif|.',
  'loop at it into data(ls). endloop.',
  'endif.',
  'endmethod.',
  'endclass.',
].join('\n');

describe('prettyPrint', () => {
  it('treats CATCH SYSTEM-EXCEPTIONS as an opener inside a method', () => {
    const lines = [
      'METHOD m.',
      '  CATCH SYSTEM-EXCEPTIONS cx = 4.',
      '    x = 1.',
      '  ENDCATCH.',
      'ENDMETHOD.',
    ];
    assert.equal(pretty(lines.map((line) => line.trim()).join('\n')), lines.join('\n'));
  });

  it('indents the next method after a missing AMDP closer', () => {
    const doc = [
      'CLASS c IMPLEMENTATION.',
      '  METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '    SELECT 1 FROM dummy;',
      'METHOD n.',
      '    WRITE 1.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(pretty(doc), doc.replace('METHOD n.', '  METHOD n.'));
  });

  it('keeps assignments to contextual keyword names inside their block', () => {
    for (const name of ['endif', 'else', 'endloop', 'cleanup', 'catch']) {
      const doc = ['IF a.', `  DATA ${name} TYPE i.`, `  ${name} = 1.`, 'ENDIF.'].join('\n');
      const state = parsed(doc);
      assert.equal(getIndentation(state, state.doc.line(3).from), 2);
      assert.equal(pretty(doc.replace(`  ${name} =`, `${name} =`)), doc);
    }
  });
  it('never moves a line that starts with * to column 1, where it would be a comment', () => {
    assert.equal(
      pretty(
        'REPORT z.\n   x = 2\n   * 3\n   + 1.\n  SELECT\n  *\n  FROM t INTO TABLE @DATA(r).\n',
      ),
      'REPORT z.\nx = 2\n  * 3\n+ 1.\nSELECT\n  *\nFROM t INTO TABLE @DATA(r).\n',
    );
  });

  it('keeps the text and the line starts of native SQL and AMDP bodies', () => {
    const exec = "EXEC SQL.\n  select 'a\n     b' from dual\nENDEXEC.\n";
    assert.equal(pretty(exec.replace('EXEC SQL', 'exec sql').replace('ENDEXEC', 'endexec')), exec);
    const execWithCloserInString =
      "EXEC SQL.\n SELECT 'a endexec.\nwrite hello\nx' FROM dual\nENDEXEC.\n";
    assert.equal(pretty(execWithCloserInString), execWithCloserInString);
    const amdp = [
      'CLASS c IMPLEMENTATION.',
      'method m by database procedure for hdb language sqlscript.',
      "    select 'x\n       y' from dummy;",
      'endmethod.',
      'ENDCLASS.',
    ].join('\n');
    const expected = [
      'CLASS c IMPLEMENTATION.',
      '  METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      "    select 'x\n       y' from dummy;",
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(pretty(amdp), expected);
    assert.equal(pretty(amdp, {}, abapWithSql(sql({ dialect: PLSQL }))), expected);
  });

  it('keeps the indentation of the first AMDP body line', () => {
    const amdp = [
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '       SELECT x FROM t;',
      '       SELECT y FROM t;',
      'ENDMETHOD.',
    ].join('\n');
    assert.equal(pretty(amdp), amdp);
    assert.equal(pretty(amdp, {}, abapWithSql(sql({ dialect: PLSQL }))), amdp);
  });

  it('keeps native SQL text on the last body line, beside ENDEXEC and in unfinished blocks', () => {
    for (const doc of [
      'EXEC SQL.\n   SELECT x FROM t ENDEXEC.',
      'EXEC SQL.\n   SELECT x\n     FROM t ENDEXEC.',
      "EXEC SQL.\nSELECT 'abc\n   def",
      'EXEC SQL.\n   SELECT x FROM t',
    ]) {
      assert.equal(pretty(doc), doc, doc);
    }
    // A last line of spaces in an unfinished body is where the SQL goes on being typed.
    for (const doc of [
      "EXEC SQL.\n    select 'xx\n    ",
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.\n  select 1 from dummy;\n    ',
    ]) {
      assert.equal(pretty(doc), doc, doc);
      assert.equal(pretty(doc, {}, abapWithSql(sql({ dialect: PLSQL }))), doc, doc);
    }
    // SQL may start right behind the header, and the text may end with a keyword.
    assert.equal(
      pretty('exec sql.select a from t\n  endexec.'),
      'EXEC SQL.select a from t\nENDEXEC.',
    );
    assert.equal(pretty('exec sql.\n  select'), 'EXEC SQL.\n  select');
    // ENDEXEC on a line of its own is ABAP and gets the block's indentation.
    assert.equal(
      pretty('IF a.\nEXEC SQL.\n   SELECT x FROM t\n      ENDEXEC.\nENDIF.'),
      'IF a.\n  EXEC SQL.\n   SELECT x FROM t\n  ENDEXEC.\nENDIF.',
    );
  });

  it('upper-cases keywords and reindents, keeping names, literals and comments', () => {
    assert.equal(
      pretty(source),
      [
        'CLASS lcl DEFINITION.',
        '  PUBLIC SECTION.',
        '    METHODS run.',
        'ENDCLASS.',
        'CLASS lcl IMPLEMENTATION.',
        '  METHOD run.',
        '* Star comment: if x.',
        "    DATA(lv_if) = 'if endif'. \" if comment",
        '    IF lv_if EQ `x` AND abap_true = me->if ##needed.',
        '      WRITE: / |if { lv_if } endif|.',
        '      LOOP AT it INTO DATA(ls). ENDLOOP.',
        '    ENDIF.',
        '  ENDMETHOD.',
        'ENDCLASS.',
      ].join('\n'),
    );
  });

  it('declines when the document takes too long to parse', (t) => {
    let now = 0;
    t.mock.method(Date, 'now', () => (now += 100));
    const state = EditorState.create({ doc: 'if a = 1.\n'.repeat(2000), extensions: abap() });
    const edits: Transaction[] = [];
    assert.equal(prettyPrint()({ state, dispatch: (tr) => edits.push(tr) }), false);
    assert.equal(edits.length, 0);
  });

  it('formats past the part of a long document the editor had parsed', (t) => {
    const block = 'if a = 1.\nb = 2.\nendif.\n';
    // A clock that ticks 0.001 ms each time the parse reads it: the command's parse budget then
    // counts parse steps, which a busy machine cannot cut short. A new state parses only the
    // document's start whatever the clock says.
    let now = 0;
    t.mock.method(Date, 'now', () => (now += 0.001));
    const lines = pretty(block.repeat(2000)).split('\n');
    t.mock.restoreAll();
    assert.equal(lines.at(-3), '  b = 2.');
    assert.equal(lines.at(-2), 'ENDIF.');
  });

  it('lower-cases keywords', () => {
    assert.equal(
      pretty('IF A = 1.\nWRITE ABAP_TRUE.\nENDIF.', { keywordCase: 'lower' }),
      'if A = 1.\n  write ABAP_TRUE.\nendif.',
    );
  });

  it('indents control breaks and SELECT loops inside a macro', () => {
    const lines = [
      'DEFINE test.',
      '  AT NEW foo.',
      '    WRITE bar.',
      '  ENDAT.',
      '  SELECT * FROM mara INTO wa.',
      '    WRITE wa.',
      '  ENDSELECT.',
      '  SELECT SINGLE * FROM mara INTO wa.',
      '  WRITE wa.',
      'END-OF-DEFINITION.',
    ];
    assert.equal(pretty(lines.map((line) => line.trim()).join('\n')), lines.join('\n'));
  });

  it('indents SELECT loop bodies but not standalone aggregate SELECTs', () => {
    // Column named `max` followed by comma and `( a + b )` stays a SelectLoop; PRODUCT( qty ) is an aggregate.
    assert.equal(
      pretty(
        'SELECT max, ( a + b ) AS total FROM ztab INTO @DATA(row).\nWRITE row-total.\nENDSELECT.',
      ),
      'SELECT max, ( a + b ) AS total FROM ztab INTO @DATA(row).\n  WRITE row-total.\nENDSELECT.',
    );
    assert.equal(
      pretty('SELECT PRODUCT( qty ) FROM ztab INTO @DATA(result).\nWRITE result.'),
      'SELECT PRODUCT( qty ) FROM ztab INTO @DATA(result).\nWRITE result.',
    );
  });

  it('resumes formatting between SQL blocks and after the last block', () => {
    const body = "       select 'a\n  b' from dual";
    const block = `exec sql.\n${body}\nendexec.`;
    const expected = `  EXEC SQL.\n${body}\n  ENDEXEC.`;
    assert.equal(
      pretty(`if x.\n${block}\nwrite x.\n${block}\nwrite y.\nendif.`),
      `IF x.\n${expected}\n  WRITE x.\n${expected}\n  WRITE y.\nENDIF.`,
    );
  });

  it('marks formatting changes as one format transaction', () => {
    const state = EditorState.create({ doc: 'if x.\nwrite x.\nendif.', extensions: abap() });
    const edits: Transaction[] = [];
    assert.ok(prettyPrint()({ state, dispatch: (tr) => edits.push(tr) }));
    assert.deepEqual(
      edits.map((tr) => tr.annotation(Transaction.userEvent)),
      ['format'],
    );
    assert.equal(edits[0]?.newDoc.toString(), 'IF x.\n  WRITE x.\nENDIF.');
  });

  it('changes nothing in formatted code', () => {
    let dispatched = false;
    const state = EditorState.create({ doc: 'IF a = 1.\n  b = 2.\nENDIF.', extensions: abap() });
    assert.ok(prettyPrint()({ state, dispatch: () => (dispatched = true) }));
    assert.equal(dispatched, false);
  });
});
