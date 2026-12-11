import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Completion, CompletionContext } from '@codemirror/autocomplete';
import {
  ensureSyntaxTree,
  foldable,
  getIndentation,
  IndentContext,
  indentRange,
  matchBrackets,
} from '@codemirror/language';
import { EditorState, type Transaction } from '@codemirror/state';
import { type EditorView, keymap } from '@codemirror/view';
import * as entry from 'codemirror-lang-abap';
import { parser } from 'lezer-abap';

import { abap, abapCompletion, abapLanguage, abapSnippets } from '../src/index.ts';

function stateOf(doc: string, config?: Parameters<typeof abap>[0]): EditorState {
  const state = EditorState.create({ doc, extensions: abap(config) });
  ensureSyntaxTree(state, doc.length, 5000);
  // ensureSyntaxTree finishes the parse; an update moves the finished tree into the state.
  return state.update({}).state;
}

/** Completions at the end of `doc`, with `label:type` strings for each option, or null. */
function complete(doc: string, explicit = false) {
  const result = abapCompletion(new CompletionContext(stateOf(doc), doc.length, explicit));
  return result && { ...result, labels: result.options.map((o) => `${o.label}:${o.type}`) };
}

/** The text a completion inserts into an empty document, with a stand-in editor view. */
function expand(option: Completion): string {
  return applied(option).doc.toString();
}

/** The state after applying a completion to an empty document, with a stand-in editor view. */
function applied(option: Completion): EditorState {
  const view = {
    state: stateOf(''),
    dispatch(tr: Transaction) {
      this.state = tr.state;
    },
  };
  assert.equal(typeof option.apply, 'function');
  (option.apply as (v: EditorView, c: Completion, from: number, to: number) => void)(
    view as unknown as EditorView,
    option,
    0,
    0,
  );
  return view.state;
}

/** Labels of the options completion offers at `pos` of `doc` (explicitly), as a set. */
function labelsAt(doc: string, pos = doc.length): Set<string> {
  const result = abapCompletion(new CompletionContext(stateOf(doc), pos, true));
  return new Set(result?.options.map((o) => o.label));
}

/** The document after reindenting every line, as indentSelection does. */
function reindent(doc: string): string {
  const state = stateOf(doc);
  return state.update({ changes: indentRange(state, 0, doc.length) }).state.doc.toString();
}

/** Indentation of the line Enter opens at the `|` in `doc`. */
function enterIndent(doc: string): number | null {
  const pos = doc.indexOf('|');
  const state = stateOf(doc.replace('|', ''));
  return getIndentation(new IndentContext(state, { simulateBreak: pos }), pos);
}

/**
 * Runs the key binding of `abap(config)` for `key` with the cursor at the `|` in `doc` (or the
 * selection between two `|`): the document after it with `|` at the cursor, or null when the
 * binding leaves the key to the next one.
 */
function press(key: string, doc: string, config?: Parameters<typeof abap>[0]): string | null {
  const [anchor = 0, head = anchor] = [...doc.matchAll(/\|/gu)].map((m, i) => m.index - i);
  const view = {
    state: stateOf(doc.replaceAll('|', ''), config).update({ selection: { anchor, head } }).state,
    dispatch(tr: Transaction) {
      this.state = tr.state;
    },
  };
  const binding = view.state
    .facet(keymap)
    .flat()
    .find((b) => b.key === key);
  if (!binding?.run?.(view as unknown as EditorView)) return null;
  const cursor = view.state.selection.main.head;
  return `${view.state.sliceDoc(0, cursor)}|${view.state.sliceDoc(cursor)}`;
}

/** Fold range of a 1-based line, as text, or null. */
function foldText(state: EditorState, lineNo: number): string | null {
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
    assert.match(foldText(state, 3) ?? '', /^\n\s+LOOP[\s\S]+ENDLOOP\.\n\s+$/u);
    assert.match(foldText(state, 4) ?? '', /^\n\s+b = 2\.\n\s+$/u);
    assert.equal(foldText(state, 5), null);
  });

  it('folds lower-case code and chained BEGIN OF structures', () => {
    const state = stateOf(
      'types: begin of ty,\n  a type i,\nend of ty.\nmethod x.\n  y = 1.\nendmethod.',
    );
    assert.equal(foldText(state, 1), '\n  a type i,\n');
    assert.equal(foldText(state, 4), '\n  y = 1.\n');
  });

  it('indents block bodies and dedents closing keywords', () => {
    const state = stateOf('METHOD x.\n  IF a = 1.\nb = 1.\nELSE.\nENDIF.\nENDMETHOD.');
    const indent = (n: number) => getIndentation(state, state.doc.line(n).from);
    assert.deepEqual(
      [3, 4, 5, 6].map((n) => indent(n)),
      [4, 2, 2, 0],
    );
  });

  it('matches opening and closing keywords', () => {
    const state = stateOf(SOURCE);
    const match = matchBrackets(state, SOURCE.indexOf('IF'), 1);
    assert.equal(match?.matched, true);
    assert.ok(match.end);
    assert.equal(state.sliceDoc(match.end.from, match.end.to), 'ENDIF');
    const back = matchBrackets(state, SOURCE.indexOf('ENDIF') + 5, -1);
    assert.equal(back?.matched, true);
    assert.ok(back.end);
    assert.equal(state.sliceDoc(back.end.from, back.end.to), 'IF');
    // Branch keywords have no partner and are not marked as unmatched.
    const branch = stateOf('IF a = 1.\nELSE.\nENDIF.');
    assert.equal(matchBrackets(branch, 10, 1), null);
  });

  it('folds a multi-line header from its first line', () => {
    const state = stateOf('METHOD run\n  IMPORTING iv TYPE i.\n  x = 1.\nENDMETHOD.');
    assert.equal(foldText(state, 1), '\n  IMPORTING iv TYPE i.\n  x = 1.\n');
  });

  it('selects the CASE operand first in the CASE snippet', () => {
    const state = applied(abapSnippets.find((option) => option.label === 'CASE')!);
    const { from, to } = state.selection.main;
    assert.equal(state.sliceDoc(from, to), 'value');
  });

  it('folds multi-line brackets inside them, and blocks before brackets on their line', () => {
    const state = stateOf(
      'x = VALUE #(\n  ( a = 1 )\n  ( a = 2 ) ).\nIF y = f(\n  1 ).\n  z = 1.\nENDIF.',
    );
    assert.equal(foldText(state, 1), '\n  ( a = 1 )\n  ( a = 2 ) ');
    assert.equal(foldText(state, 2), null);
    assert.equal(foldText(state, 4), '\n  1 ).\n  z = 1.\n');
  });

  it('folds branches and event blocks', () => {
    const state = stateOf(
      'START-OF-SELECTION.\n  IF a = 1.\n    b = 1.\n  ELSE.\n    b = 2.\n  ENDIF.\nEND-OF-SELECTION.\n  c = 3.',
    );
    assert.equal(foldText(state, 4), '\n    b = 2.');
    assert.match(foldText(state, 1) ?? '', /^\n\s+IF[\s\S]+ENDIF\.$/u);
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
      '       b ).',
    ].join('\n');
    const state = stateOf(doc);
    for (let n = 2; n <= state.doc.lines; n++) {
      const line = state.doc.line(n);
      assert.equal(getIndentation(state, line.from), line.text.search(/[^ ]|$/u), line.text);
    }
  });

  it('declares comments, auto-closed brackets and word characters', () => {
    const state = stateOf('x = 1.');
    assert.deepEqual(state.languageDataAt('commentTokens', 0), [{ line: '"' }]);
    const [closeBrackets] = state.languageDataAt<{ brackets: string[] }>('closeBrackets', 0);
    assert.deepEqual(closeBrackets?.brackets, ['(', '[', '{', "'", '`', '|']);
    assert.deepEqual(state.languageDataAt('wordChars', 0), ['/%$']);
  });

  it('reindents a line once a closer, branch, section or event word alone on it is complete', () => {
    const [pattern] = stateOf('x = 1.').languageDataAt<RegExp>('indentOnInput', 0);
    assert.ok(pattern);
    for (const line of [
      '  ENDIF.',
      '  endif.',
      'ELSE.',
      '  WHEN ',
      'CATCH ',
      '  public section.',
      'END OF ',
      'START-OF-SELECTION.',
      'AT SELECTION-SCREEN ',
      'AT PF5.',
      'AT PF12.',
      'END-OF-DEFINITION.',
      '  FORM ',
      'class ',
      '  )',
      ']',
    ]) {
      assert.ok(pattern.test(line), line);
    }
    for (const line of [
      '  ENDIF',
      '  ENDIF. x = 1',
      '  WHEN 1',
      'endif_flag',
      '  elsewhere',
      'endloop_x.',
      '  cleanup(',
      '  endif-',
      'class-',
      '  x = 1.',
    ]) {
      assert.ok(!pattern.test(line), line);
    }
  });

  it('indents names that start like a closer or branch as body lines', () => {
    const doc = 'TRY.\n    cleanup( lo ).\n    else( ).\n    endif-x = 1.\n  CATCH cx.\nENDTRY.';
    const state = stateOf(doc);
    const indents = [2, 3, 4, 5].map((n) => getIndentation(state, state.doc.line(n).from));
    assert.deepEqual(indents, [4, 4, 4, 2]);
  });

  it('keeps the parser copy equal to the configured parser', () => {
    // FastCopy (src/index.js) must carry every field and the prototype of LRParser.configure().
    const configured = parser.configure({ bufferLength: 128 });
    const copy = abapLanguage.parser;
    assert.equal(Object.getPrototypeOf(copy), Object.getPrototypeOf(configured));
    assert.deepEqual(Object.keys(copy).toSorted(), Object.keys(configured).toSorted());
    assert.equal(
      copy.parse('IF a = 1.\nENDIF.').toString(),
      parser.parse('IF a = 1.\nENDIF.').toString(),
    );
  });

  it('indents class sections one level deeper and folds them', () => {
    const doc = [
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS a.',
      '  PRIVATE SECTION.',
      '    DATA x TYPE i.',
      'ENDCLASS.',
    ].join('\n');
    const state = stateOf(doc);
    for (let n = 2; n <= state.doc.lines; n++) {
      const line = state.doc.line(n);
      assert.equal(getIndentation(state, line.from), line.text.search(/[^ ]|$/u), line.text);
    }
    assert.equal(foldText(state, 2), '\n    METHODS a.');
  });

  it('indents new lines in branches, events and lower-case sections', () => {
    const cases: [string, number[]][] = [
      ['CASE a.\n  WHEN 1.\n    b = 1.\n\n  WHEN 2.\nENDCASE.', [2, 4, 4, 2]],
      ['START-OF-SELECTION.\n  x = 1.\n\nEND-OF-SELECTION.\n  y = 1.', [2, 2, 0, 2]],
      ['class c definition.\n  public section.\n\n  private section.\nendclass.', [2, 4, 2, 0]],
      ['x = f(\n  a ).\ny = lt[\n  1 ].', [2, 0, 2]],
    ];
    for (const [doc, expected] of cases) {
      const state = stateOf(doc);
      const lines = expected.map((_, i) => getIndentation(state, state.doc.line(i + 2).from));
      assert.deepEqual(lines, expected, doc);
    }
  });

  it('indents the line Enter opens after a statement or header', () => {
    // [document, text the cursor follows, expected indentation]
    const cases: [string, string, number][] = [
      ['CASE a.\n  WHEN 1.\nENDCASE.', 'WHEN 1.', 4],
      ['CASE a.\n  WHEN 1.\n    b = 1.\nENDCASE.', 'b = 1.', 4],
      ['CASE a.\n  WHEN 1.\n    IF b.\n    ENDIF.\nENDCASE.', 'ENDIF.', 4],
      ['METHOD m.\n  CASE a.\n    WHEN 1.\n  ENDCASE.\nENDMETHOD.', 'ENDCASE.', 2],
      ['IF a.\nELSE.\n  b = 1.\nENDIF.', 'b = 1.', 2],
      ['TRY.\n  CATCH cx.\nENDTRY.', 'CATCH cx.', 4],
      ['START-OF-SELECTION.\n  x = 1.\nFORM f.\nENDFORM.', 'x = 1.', 2],
      ['START-OF-SELECTION.\n  LOOP AT t INTO w.\n  ENDLOOP.', 'ENDLOOP.', 2],
      ['CLASS c DEFINITION.\n  PUBLIC SECTION.\n    METHODS a.\nENDCLASS.', 'METHODS a.', 4],
      ['CLASS c IMPLEMENTATION.\n  METHOD m.\n  ENDMETHOD.\nENDCLASS.', 'ENDMETHOD.', 2],
      ['x = 1.\ny = 2.', 'x = 1.', 0],
    ];
    for (const [doc, after, expected] of cases) {
      const state = stateOf(doc);
      const pos = doc.indexOf(after) + after.length;
      assert.equal(
        getIndentation(new IndentContext(state, { simulateBreak: pos }), pos),
        expected,
        doc,
      );
    }
  });

  it('keeps `*` comment lines in column 1', () => {
    const doc =
      'METHOD m.\n  IF a = 1.\n* note\n    x = 1\n* in a statement\n      + 2.\n    " other\n  ENDIF.\nENDMETHOD.';
    const state = stateOf(doc);
    const indents = [3, 5, 7].map((n) => getIndentation(state, state.doc.line(n).from));
    assert.deepEqual(indents, [0, 0, 4]);
    // Enter in front of a `*` comment leaves it a comment.
    const pos = doc.indexOf('* note');
    assert.equal(getIndentation(new IndentContext(state, { simulateBreak: pos }), pos), 0);
  });

  it('does not fold blocks on one line', () => {
    const state = stateOf('IF a = 1. b = 1. ENDIF.\nCASE a. WHEN 1. ENDCASE.');
    assert.equal(foldText(state, 1), null);
    assert.equal(foldText(state, 2), null);
  });

  it('matches BEGIN OF with END OF', () => {
    const doc = 'TYPES: BEGIN OF ty,\n  a TYPE i,\nEND OF ty.';
    const match = matchBrackets(stateOf(doc), doc.indexOf('BEGIN'), 1);
    assert.equal(match?.matched, true);
    assert.equal(match.end?.from, doc.indexOf('END'));
  });

  it('completes keywords, types, functions, snippets and declared names', () => {
    const doc =
      'DATA lv_total TYPE i.\nDATA(lo) = NEW zcl( ).\nFIELD-SYMBOLS <fs> TYPE any.\nx = lv';
    const result = complete(doc);
    assert.ok(result);
    assert.equal(result.from, doc.length - 'lv'.length);
    for (const label of [
      'lv_total:variable',
      'lo:variable',
      '<fs>:variable',
      'LOOP:keyword',
      'END-OF-DEFINITION:keyword',
      'string:type',
      'condense:function',
      'abap_true:constant',
    ]) {
      assert.ok(result.labels.includes(label), label);
    }
    // The word being typed is no declared name.
    assert.ok(!result.labels.includes('lv:variable'));
    assert.ok(result.options.some((o) => o.label === 'TRY' && o.apply));
    assert.equal(complete("x = 'ab"), null);
    assert.equal(complete('" note'), null);
    assert.equal(complete('x = |te'), null);
    assert.ok(complete('x = |{ lv'));
    assert.equal(complete('x = 1. '), null);
    assert.ok(complete('x = 1. ', true));
    assert.ok(abapSnippets.length > 5);
  });

  it('completes the names of the enclosing procedure and the global ones only', () => {
    const doc = [
      'DATA gv_count TYPE i.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD a.',
      '    DATA lv_in_a TYPE i.',
      '  ENDMETHOD.',
      '  METHOD b.',
      '    DATA(lv_in_b) = 1.',
      '    x = lv',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const pos = doc.indexOf('x = lv') + 'x = lv'.length;
    const result = abapCompletion(new CompletionContext(stateOf(doc), pos, false));
    assert.ok(result);
    const labels = new Set(result.options.map((o) => o.label));
    assert.ok(labels.has('lv_in_b'));
    assert.ok(labels.has('gv_count'));
    assert.ok(!labels.has('lv_in_a'));
    const shadowing = doc.replace('DATA(lv_in_b)', 'DATA(gv_count)');
    const shadowed = abapCompletion(new CompletionContext(stateOf(shadowing), pos, false));
    assert.equal(shadowed?.options.filter((o) => o.label === 'gv_count').length, 1);
    assert.equal(
      abapCompletion(new CompletionContext(stateOf(String.raw`x = |a\n`), 8, true)),
      null,
    );
  });

  it('offers each block snippet as code that parses into its block', () => {
    const expected: [string, string, string][] = [
      ['IF', 'block', 'IfBlock'],
      ['IF', '/ ELSE block', 'IfBlock'],
      ['CASE', 'block', 'CaseBlock'],
      ['LOOP', 'AT ... INTO DATA( )', 'LoopBlock'],
      ['LOOP', 'AT ... ASSIGNING FIELD-SYMBOL( )', 'LoopBlock'],
      ['DO', 'block', 'DoBlock'],
      ['WHILE', 'block', 'WhileBlock'],
      ['TRY', 'block', 'TryBlock'],
      ['METHOD', 'implementation', 'MethodBlock'],
      ['CLASS', 'definition', 'ClassBlock'],
      ['CLASS', 'implementation', 'ClassBlock'],
      ['SELECT', 'INTO TABLE @DATA( )', 'Statement'],
    ];
    assert.deepEqual(
      abapSnippets.map((o) => [o.label, o.detail, o.type]),
      expected.map(([label, detail]) => [label, detail, 'keyword']),
    );
    for (const [i, option] of abapSnippets.entries()) {
      const code = expand(option);
      const tree = parser.parse(code);
      assert.equal(tree.topNode.firstChild?.name, expected[i]?.[2], code);
      assert.ok(!tree.toString().includes('\u26a0'), code);
      assert.ok(code.startsWith(`${option.label} `) || code.startsWith(`${option.label}.`), code);
      if (expected[i]?.[1] === '/ ELSE block') assert.match(code, /\nELSE\./u);
      if (option.label === 'TRY') assert.match(code, /\n {2}CATCH /u);
    }
  });

  it('offers every keyword once, block words written as in code', () => {
    const result = complete('x', true);
    assert.ok(result);
    const keywords = result.options.filter((o) => o.type === 'keyword' && !o.apply);
    const labels = keywords.map((o) => o.label);
    assert.equal(new Set(labels).size, labels.length);
    for (const word of ['ENDIF', 'END-OF-DEFINITION', 'TEST-SEAM', 'DATA', 'EQ']) {
      assert.ok(labels.includes(word), word);
    }
    assert.ok(!labels.includes('CATCH-SYSTEM-EXCEPTIONS'));
    assert.ok(!labels.includes('BLOCKHEADER'));
    for (const label of ['me:variable', 'sy:variable', 'abap_true:constant']) {
      assert.ok(result.labels.includes(label), label);
    }
  });

  it('completes field symbols, namespaces, RAP names and components as one word', () => {
    for (const word of ['<fs', '/scwm/cl', '%con', '$tmp', 'ls-com']) {
      const doc = `x = ${word}`;
      const result = complete(doc);
      assert.equal(result?.from, 4, doc);
      assert.ok(result.validFor instanceof RegExp);
      assert.ok(result.validFor.test(`${word}x`), word);
    }
    const { validFor } = complete('x = a') ?? {};
    assert.ok(validFor instanceof RegExp);
    assert.ok(!validFor.test('a b'));
    assert.ok(!validFor.test('a('));
    assert.ok(!validFor.test('a<'));
    assert.equal(complete('x = 1 ##NEED'), null);
  });

  it('keeps the names of forms, function modules and dialog modules local', () => {
    const doc = [
      'x = lv',
      'FORM f.',
      '  DATA lv_form TYPE i.',
      'ENDFORM.',
      'FUNCTION z_f.',
      '  DATA lv_function LIKE lv_form.',
      'ENDFUNCTION.',
      'MODULE m OUTPUT.',
      '  DATA lv_module TYPE i.',
      'ENDMODULE.',
      'DATA lv_global TYPE i.',
      'y = z.',
      '',
    ].join('\n');
    const top = labelsAt(doc, 'x = lv'.length);
    const end = labelsAt(doc);
    for (const labels of [top, end]) {
      assert.ok(labels.has('lv_global'));
      for (const local of ['lv_form', 'lv_function', 'lv_module', 'y', 'z']) {
        assert.ok(!labels.has(local), local);
      }
    }
    assert.ok(labelsAt(doc, doc.indexOf('ENDFUNCTION')).has('lv_function'));
    assert.ok(labelsAt(doc, doc.indexOf('ENDMODULE')).has('lv_module'));
    assert.ok(labelsAt(doc, doc.indexOf('ENDFORM')).has('lv_form'));
    assert.ok(!labelsAt(doc, doc.indexOf('FORM f.')).has('lv_form'));
    const options = abapCompletion(new CompletionContext(stateOf(doc), doc.length, true))?.options;
    assert.ok(options?.every((o) => typeof o.label === 'string' && o.label !== ''));
  });

  it('completes the names declared with TYPE or LIKE, not other names', () => {
    const doc = [
      'TYPES: BEGIN OF ty,',
      '  comp TYPE i,',
      'END OF ty.',
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS m IMPORTING iv_in TYPE i RETURNING VALUE(rv) TYPE i.',
      '    DATA mv LIKE comp.',
      'ENDCLASS.',
      'PARAMETERS p_x TYPE i.',
      'x = ',
    ].join('\n');
    const options = complete(doc, true)?.options ?? [];
    const labels = new Set(options.filter((o) => o.type === 'variable').map((o) => o.label));
    for (const name of ['comp', 'iv_in', 'mv', 'p_x']) assert.ok(labels.has(name), name);
    for (const name of ['ty', 'c', 'm', 'x', 'i', '(rv)']) assert.ok(!labels.has(name), name);
  });

  it('completes the names of a procedure left open at the end of the document', () => {
    assert.ok(labelsAt('METHOD m.\n  DATA lv_open TYPE i.\n  x = lv').has('lv_open'));
  });

  it('does not offer the name being declared', () => {
    assert.ok(!labelsAt('DATA(lv_new').has('lv_new'));
    assert.ok(!labelsAt('DATA lv_new TYPE i.\nx = lv_new').has('lv_new'));
  });

  it('matches END OF back to its BEGIN OF', () => {
    const doc = 'TYPES: BEGIN OF ty,\n  a TYPE i,\nEND OF ty.';
    const match = matchBrackets(stateOf(doc), doc.indexOf('END') + 3, -1);
    assert.equal(match?.matched, true);
    assert.equal(match.end?.from, doc.indexOf('BEGIN'));
  });

  it('folds a branch only when its body goes on after the branch line', () => {
    const state = stateOf('CASE a.\n  WHEN 1. b = 1.\n  WHEN 2.\n    c = 1.\nENDCASE.');
    assert.equal(foldText(state, 2), null);
    assert.equal(foldText(state, 3), '\n    c = 1.');
  });

  it('indents the continuation lines of a statement', () => {
    const state = stateOf('DATA: a TYPE i,\n      b TYPE i.\nx = a +\n  b.');
    assert.deepEqual(
      [2, 4].map((n) => getIndentation(state, state.doc.line(n).from)),
      [6, 2],
    );
  });

  it('keeps the pretty printer layout of continuation lines when reindenting', () => {
    const docs = [
      'METHODS run\n  IMPORTING\n    iv TYPE i\n  RETURNING\n    VALUE(rv) TYPE i.',
      'TYPES: BEGIN OF ty,\n         a TYPE i,\n       END OF ty.',
      'CONSTANTS:\n  BEGIN OF c_x,\n    a TYPE i VALUE 1,\n  END OF c_x.',
      'DATA: a TYPE i,\n      b TYPE i.',
      'IF a = 1\nOR b = 2.\n  x = 1.\nENDIF.',
      'METHOD m.\n  TYPES BEGIN OF ty.\n  TYPES a TYPE i.\n  TYPES END OF ty.\nENDMETHOD.',
      'TYPES:\n  BEGIN OF ty.\n    INCLUDE TYPE ty_base.\nTYPES: b TYPE i,\n  END OF ty.',
      'x = |a{\n  b }c|.\ny = f(\n      a = 1\n    )->g( ).',
    ];
    for (const doc of docs) assert.equal(reindent(doc), doc);
    // A continuation line moves with its statement's first line.
    assert.equal(
      reindent('METHOD m.\nMETHODS run\n  IMPORTING\n    iv TYPE i.\nENDMETHOD.'),
      'METHOD m.\n  METHODS run\n    IMPORTING\n      iv TYPE i.\nENDMETHOD.',
    );
  });

  it('indents a new continuation line in the pretty printer layout', () => {
    const cases: [string, number][] = [
      ['DATA: a TYPE i,|', 6],
      ['TYPES: BEGIN OF ty,|', 9],
      ['TYPES: BEGIN OF ty,\n         a TYPE i,|', 9],
      ['METHODS run|', 2],
      ['METHODS run\n  IMPORTING|', 4],
      ['METHODS run\n  IMPORTING\n    iv TYPE i|', 4],
      ['x = a| + b.', 2],
      ['METHOD m.\n  x = a +|\nENDMETHOD.', 4],
      ['CLASS c DEFINITION.\n  PUBLIC SECTION.\n    METHODS run|\nENDCLASS.', 6],
      ['CLASS c DEFINITION.\n  PUBLIC SECTION.\n    METHODS run.|\nENDCLASS.', 4],
    ];
    for (const [doc, expected] of cases) assert.equal(enterIndent(doc), expected, doc);
  });

  it('nests the blocks of a macro body by the first word of each line', () => {
    const doc = [
      'METHOD m.',
      '  DEFINE m.',
      '    IF &1 = 1.',
      '      &2 = 1.',
      '    ELSE.',
      '      CASE &1.',
      '        WHEN 1.',
      '          TRY.',
      '              x = 1.',
      '            CATCH cx_root.',
      '          ENDTRY.',
      '      ENDCASE.',
      '    ENDIF.',
      '  END-OF-DEFINITION.',
      'ENDMETHOD.',
    ].join('\n');
    assert.equal(reindent(doc.replaceAll(/^ +/gmu, '')), doc);
    assert.equal(enterIndent('DEFINE m.\n  IF &1 = 1.|\nEND-OF-DEFINITION.'), 4);
  });

  it('adds the closer of a block left open on Enter after its opening statement', () => {
    const cases: [string, string][] = [
      ['IF x.|', 'IF x.\n  |\nENDIF.'],
      ['if x.|  ', 'if x.\n  |\nendif.'],
      [
        'METHOD m.\n  LOOP AT t INTO x.|\nENDMETHOD.',
        'METHOD m.\n  LOOP AT t INTO x.\n    |\n  ENDLOOP.\nENDMETHOD.',
      ],
      ['TRY.|', 'TRY.\n    |\nENDTRY.'],
      ['CLASS c DEFINITION.|', 'CLASS c DEFINITION.\n  |\nENDCLASS.'],
      ['DEFINE m.|', 'DEFINE m.\n  |\nEND-OF-DEFINITION.'],
      ['TEST-SEAM s.|', 'TEST-SEAM s.\n  |\nEND-TEST-SEAM.'],
      ['SELECT * FROM t INTO @DATA(r).|', 'SELECT * FROM t INTO @DATA(r).\n  |\nENDSELECT.'],
    ];
    for (const [doc, expected] of cases) assert.equal(press('Enter', doc), expected, doc);
  });

  it('leaves Enter alone where the block is closed or the cursor is elsewhere', () => {
    const docs = [
      'IF x.|\nENDIF.',
      'IF a.\n  IF b.|\n  x = 1.\nENDIF.',
      'METHOD m.\n  IF a.|\n  x = 1.\nENDMETHOD.\nENDIF.',
      'IF a.\n  WHILE b.|\nENDIF.\nENDWHILE.',
      'IF x|',
      'IF x.| y = 1.',
      '|IF x.',
      'IF |x.|',
      'IF a.\nELSE.|',
      'SELECT SINGLE a FROM t INTO @x.|',
      'CLASS c DEFINITION DEFERRED.|',
      'DATA: BEGIN OF s,|',
      '" IF x.|',
    ];
    for (const doc of docs) assert.equal(press('Enter', doc), null, doc);
    assert.equal(press('Enter', 'IF x.|', { closeBlocks: false }), null);
  });

  it('toggles `*` comments in column 1 as ADT does', () => {
    const cases: [string, string | null][] = [
      ['* old|\nx = 1.', ' old|\nx = 1.'],
      ['|  x = 1.', '|*  x = 1.'],
      ['|*  x = 1.', '|  x = 1.'],
      ['|IF a.\n  x = 1.\n\nENDIF.\n|', '*IF a.\n*  x = 1.\n\n*ENDIF.\n|'],
      ['|*IF a.\n*  x = 1.\n|y = 1.', 'IF a.\n  x = 1.\n|y = 1.'],
      ['|* a\nx = 1.|', '** a\n*x = 1.|'],
      ['|" a\nx = 1.|', '*" a\n*x = 1.|'],
      // `"` comments and empty lines are left to the default toggleComment.
      ['  " x = 1.|', null],
      ['|', null],
    ];
    for (const [doc, expected] of cases) assert.equal(press('Mod-/', doc), expected, doc);
  });

  it('indents TRY bodies by the keyword at the line start only', () => {
    const doc = [
      'TRY.',
      '    WRITE endtry.',
      '    PERFORM catch.',
      '    ls-endtry = 1.',
      '  ENDTRY.',
    ].join('\n');
    const state = stateOf(doc);
    const indents = [2, 3, 4, 5].map((n) => getIndentation(state, state.doc.line(n).from));
    assert.deepEqual(indents, [4, 4, 4, 0]);
  });

  it('adds the completion source to the language data', () => {
    const sources = stateOf('x').languageDataAt('autocomplete', 0);
    assert.ok(sources.includes(abapCompletion));
  });

  it('exports the public API by package name', () => {
    assert.equal(abapLanguage.name, 'abap');
    assert.deepEqual(Object.keys(entry).toSorted(), [
      'abap',
      'abapCompletion',
      'abapLanguage',
      'abapSnippets',
    ]);
    assert.equal(entry.abapLanguage, abapLanguage);
    assert.equal(entry.abap().language, abapLanguage);
  });
});
