import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EditorState, type Transaction } from '@codemirror/state';

import { abap, prettyPrint, type PrettyPrintOptions } from '../src/index.ts';

/** The document after running prettyPrint on `doc`. */
function pretty(doc: string, options?: PrettyPrintOptions): string {
  let state = EditorState.create({ doc, extensions: abap() });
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

  it('formats past the part of a long document the editor had parsed', () => {
    const block = 'if a = 1.\nb = 2.\nendif.\n';
    const lines = pretty(block.repeat(2000)).split('\n');
    assert.equal(lines.at(-3), '  b = 2.');
    assert.equal(lines.at(-2), 'ENDIF.');
  });

  it('lower-cases keywords', () => {
    assert.equal(
      pretty('IF A = 1.\nWRITE ABAP_TRUE.\nENDIF.', { keywordCase: 'lower' }),
      'if A = 1.\n  write ABAP_TRUE.\nendif.',
    );
  });

  it('leaves native SQL and AMDP bodies alone', () => {
    const doc = [
      'exec sql.',
      '  select a from t',
      'endexec.',
      'method m by database procedure for hdb language sqlscript.',
      '  select * from t;',
      'endmethod.',
    ].join('\n');
    assert.equal(
      pretty(doc),
      [
        'EXEC SQL.',
        '  select a from t',
        'ENDEXEC.',
        'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
        '  select * from t;',
        'ENDMETHOD.',
      ].join('\n'),
    );
  });

  it('changes nothing in formatted code', () => {
    let dispatched = false;
    const state = EditorState.create({ doc: 'IF a = 1.\n  b = 2.\nENDIF.', extensions: abap() });
    assert.ok(prettyPrint()({ state, dispatch: () => (dispatched = true) }));
    assert.equal(dispatched, false);
  });
});
