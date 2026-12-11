import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ensureSyntaxTree, foldable, getIndentation, matchBrackets } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import * as entry from 'codemirror-lang-abap';
import { parser } from 'lezer-abap';
import { abap, abapLanguage } from '../src/index.js';

function stateOf(doc) {
  const state = EditorState.create({ doc, extensions: abap() });
  ensureSyntaxTree(state, doc.length, 5000);
  // ensureSyntaxTree finishes the parse; an update moves the finished tree into the state.
  return state.update({}).state;
}

/** Fold range of a 1-based line, as text, or null. */
function foldText(state, lineNo) {
  const line = state.doc.line(lineNo);
  const range = foldable(state, line.from, line.to);
  return range && state.sliceDoc(range.from, range.to);
}

const SOURCE = `CLASS lcl IMPLEMENTATION.
  METHOD do_run.
    IF a = 1.
      LOOP AT lt_rows INTO DATA(ls_row).
        b = 2.
      ENDLOOP.
    ENDIF.
  ENDMETHOD.
ENDCLASS.`;

describe('codemirror-lang-abap', () => {
  it('folds blocks from the opening statement to the closing keyword', () => {
    const state = stateOf(SOURCE);
    assert.equal(foldText(state, 2)?.trim(), SOURCE.split('\n').slice(2, 7).join('\n').trim());
    assert.match(foldText(state, 3) ?? '', /^\n\s+LOOP[\s\S]+ENDLOOP\.\n\s+$/);
    assert.match(foldText(state, 4) ?? '', /^\n\s+b = 2\.\n\s+$/);
    assert.equal(foldText(state, 5), null);
  });

  it('folds lower-case code and chained BEGIN OF structures', () => {
    const state = stateOf(
      'types: begin of ty,\n  a type i,\nend of ty.\nmethod x.\n  y = 1.\nendmethod.'
    );
    assert.equal(foldText(state, 1), '\n  a type i,\n');
    assert.equal(foldText(state, 4), '\n  y = 1.\n');
  });

  it('indents block bodies and dedents closing keywords', () => {
    const state = stateOf('METHOD x.\n  IF a = 1.\nb = 1.\nELSE.\nENDIF.\nENDMETHOD.');
    const indent = (n) => getIndentation(state, state.doc.line(n).from);
    assert.deepEqual(
      [3, 4, 5, 6].map((n) => indent(n)),
      [4, 2, 2, 0]
    );
  });

  it('matches opening and closing keywords', () => {
    const state = stateOf(SOURCE);
    const match = matchBrackets(state, SOURCE.indexOf('IF'), 1);
    assert.equal(match?.matched, true);
    assert.equal(state.sliceDoc(match.end.from, match.end.to), 'ENDIF');
    const back = matchBrackets(state, SOURCE.indexOf('ENDIF') + 5, -1);
    assert.equal(back?.matched, true);
    assert.equal(state.sliceDoc(back.end.from, back.end.to), 'IF');
    // Branch keywords have no partner and are not marked as unmatched.
    const branch = stateOf('IF a = 1.\nELSE.\nENDIF.');
    assert.equal(matchBrackets(branch, 10, 1), null);
  });

  it('folds a multi-line header from its first line', () => {
    const state = stateOf('METHOD run\n  IMPORTING iv TYPE i.\n  x = 1.\nENDMETHOD.');
    assert.equal(foldText(state, 1), '\n  IMPORTING iv TYPE i.\n  x = 1.\n');
  });

  it('folds branches and event blocks', () => {
    const state = stateOf(
      'START-OF-SELECTION.\n  IF a = 1.\n    b = 1.\n  ELSE.\n    b = 2.\n  ENDIF.\nEND-OF-SELECTION.\n  c = 3.'
    );
    assert.equal(foldText(state, 4), '\n    b = 2.');
    assert.match(foldText(state, 1) ?? '', /^\n\s+IF[\s\S]+ENDIF\.$/);
  });

  it('indents CASE, TRY and open brackets as written in canonical layout', () => {
    const doc = [
      'CASE a.',
      '  WHEN 1.',
      '    b = 1.',
      '  WHEN OTHERS.',
      'ENDCASE.',
      'TRY.',
      '    x = 1.',
      '  CATCH cx_root.',
      '    x = 2.',
      'ENDTRY.',
      'y = COND #(',
      '  WHEN a = 1 THEN 2 ).',
      'z = f( a,',
      '       b ).'
    ].join('\n');
    const state = stateOf(doc);
    for (let n = 2; n <= state.doc.lines; n++) {
      const line = state.doc.line(n);
      assert.equal(getIndentation(state, line.from), /^ */.exec(line.text)[0].length, line.text);
    }
  });

  it('declares comments, auto-closed brackets and word characters', () => {
    const state = stateOf('x = 1.');
    const data = (name) => state.languageDataAt(name, 0).flat();
    assert.deepEqual(data('commentTokens'), [{ line: '"' }]);
    assert.deepEqual(data('closeBrackets')[0].brackets, ['(', '[', '{', "'", '`']);
    assert.ok(data('wordChars').join('').includes('/'));
  });

  it('keeps the parser copy equal to the configured parser', () => {
    // FastCopy (src/index.js) must carry every field and the prototype of LRParser.configure().
    const configured = parser.configure({ bufferLength: 128 });
    const copy = abapLanguage.parser;
    assert.equal(Object.getPrototypeOf(copy), Object.getPrototypeOf(configured));
    assert.deepEqual(Object.keys(copy).toSorted(), Object.keys(configured).toSorted());
    assert.equal(
      copy.parse('IF a = 1.\nENDIF.').toString(),
      parser.parse('IF a = 1.\nENDIF.').toString()
    );
  });

  it('indents class sections one level deeper and folds them', () => {
    const doc = [
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS a.',
      '  PRIVATE SECTION.',
      '    DATA x TYPE i.',
      'ENDCLASS.'
    ].join('\n');
    const state = stateOf(doc);
    for (let n = 2; n <= state.doc.lines; n++) {
      const line = state.doc.line(n);
      assert.equal(getIndentation(state, line.from), /^ */.exec(line.text)[0].length, line.text);
    }
    assert.equal(foldText(state, 2), '\n    METHODS a.');
  });

  it('exports the public API by package name', () => {
    assert.deepEqual(Object.keys(entry).toSorted(), ['abap', 'abapLanguage']);
    assert.equal(entry.abapLanguage, abapLanguage);
    assert.equal(entry.abap().language, abapLanguage);
  });
});
