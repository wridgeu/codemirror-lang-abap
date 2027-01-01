import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';

import {
  type Completion,
  CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { insertNewlineAndIndent } from '@codemirror/commands';
import {
  ensureSyntaxTree,
  foldable,
  getIndentation,
  IndentContext,
  indentOnInput,
  indentRange,
  indentService,
  indentUnit,
  matchBrackets,
  syntaxTree,
} from '@codemirror/language';
import { EditorSelection, EditorState, StateEffect, Transaction } from '@codemirror/state';
import { type EditorView, keymap } from '@codemirror/view';
import * as entry from 'codemirror-lang-abap';
import { parser } from 'lezer-abap';

import { abapCompletionSource } from '../src/complete.ts';
import {
  abap,
  abapCompletion,
  abapCompletionPath,
  abapLanguage,
  abapSnippets,
} from '../src/index.ts';
import { ADDITIONS, COMMON_STATEMENTS } from '../src/statements.ts';
import { parsed } from './parsed.ts';

function stateOf(doc: string, config?: Parameters<typeof abap>[0]): EditorState {
  return parsed(doc, abap(config));
}

/** Calls abapCompletion synchronously. */
const completeAt = (state: EditorState, pos: number, explicit: boolean) =>
  abapCompletion(new CompletionContext(state, pos, explicit)) as CompletionResult | null;

/** Completions at the end of `doc`, with `label:type` strings for each option, or null. */
function complete(doc: string, explicit = false) {
  const result = completeAt(stateOf(doc), doc.length, explicit);
  return result && { ...result, labels: result.options.map((o) => `${o.label}:${o.type}`) };
}

/** The text a completion inserts into an empty document, with a stand-in editor view. */
function expand(option: Completion): string {
  return applied(option).doc.toString();
}

/** The state after applying a completion to an empty document, with a stand-in editor view. */
function applied(option: Completion, multiple = false): EditorState {
  const view = {
    state: multiple
      ? EditorState.create({ extensions: EditorState.allowMultipleSelections.of(true) })
      : stateOf(''),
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

/** The selector chain abapCompletionPath gives at the end of `doc`. */
const path = (doc: string) =>
  abapCompletionPath(new CompletionContext(stateOf(doc), doc.length, false));

/** Keyword and snippet labels offered at the end of `doc` by abap(config)'s source. */
function keywordsOffered(doc: string, config?: Parameters<typeof abap>[0]) {
  const state = stateOf(doc, config);
  const [source] = state.languageDataAt<typeof abapCompletion>('autocomplete', doc.length);
  assert.ok(source);
  const result = source(new CompletionContext(state, doc.length, true)) as CompletionResult | null;
  return new Set(result?.options.filter((o) => o.type === 'keyword').map((o) => o.label));
}

/**
 * The top-level nodes snippet code parses into (an expression as the right side of an
 * assignment), asserting it parses without errors.
 */
function parsedTops(code: string): string {
  const tree = parser.parse(code.includes('#(') ? `x = ${code}.` : code);
  assert.ok(!tree.toString().includes('\u26a0'), code);
  const tops = [];
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) tops.push(node.name);
  return tops.join(' ');
}

/** Labels of the options completion offers at `pos` of `doc` (explicitly), as a set. */
function labelsAt(doc: string, pos = doc.length): Set<string> {
  const result = completeAt(stateOf(doc), pos, true);
  return new Set(result?.options.map((o) => o.label));
}

/** The document after reindenting every line, as indentSelection does. */
function reindent(doc: string): string {
  const state = stateOf(doc);
  return state.update({ changes: indentRange(state, 0, doc.length) }).state.doc.toString();
}

/**
 * Milliseconds to compute the indentation of every line of `doc`: the median of five runs, which
 * one slow run (a collection, another process) does not move.
 */
function reindentTime(doc: string): number {
  const state = stateOf(doc);
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    indentRange(state, 0, doc.length);
    return performance.now() - start;
  });
  return times.toSorted((a, b) => a - b)[2] ?? 0;
}

/** Indentation of the line Enter opens at the `|` in `doc`. */
function enterIndent(doc: string): number | null {
  const pos = doc.indexOf('|');
  const state = stateOf(doc.replace('|', ''));
  return getIndentation(new IndentContext(state, { simulateBreak: pos }), pos);
}

/**
 * The document after typing `text` character by character, where Enter indents each new line. The
 * clock stands still, which gives each edit all the time it takes to parse.
 */
function typeText(t: TestContext, text: string): string {
  t.mock.method(Date, 'now', () => 0);
  let state = stateOf('', { closeBlocks: false });
  state = state.update({ effects: StateEffect.appendConfig.of(indentOnInput()) }).state;
  const dispatch = (tr: Transaction) => {
    state = tr.state;
  };
  for (const char of text) {
    if (char === '\n') insertNewlineAndIndent({ state, dispatch });
    else dispatch(state.update(state.replaceSelection(char), { userEvent: 'input.type' }));
  }
  return state.doc.toString();
}

/**
 * Runs the key binding of `abap()` for `key` with the cursor at the `|` in `doc` (or the
 * selection between two `|`): the document after it with `|` at the cursor, or null when the
 * binding leaves the key to the next one.
 */
function press(key: string, doc: string): string | null {
  const [anchor = 0, head = anchor] = [...doc.matchAll(/\|/gu)].map((m, i) => m.index - i);
  const state = stateOf(doc.replaceAll('|', '')).update({ selection: { anchor, head } }).state;
  const edit = runKey(state, key);
  if (!edit) return null;
  const cursor = edit.state.selection.main.head;
  return `${edit.state.sliceDoc(0, cursor)}|${edit.state.sliceDoc(cursor)}`;
}

/** What the registered binding of `key` returns, and the transactions it dispatches. */
function tryKey(state: EditorState, key: string) {
  const binding = state
    .facet(keymap)
    .flat()
    .find((b) => b.key === key);
  assert.ok(binding?.run, `missing key binding for ${key}`);
  const edits: Transaction[] = [];
  const handled = binding.run({
    state,
    dispatch: (tr: Transaction) => edits.push(tr),
  } as unknown as EditorView);
  return { handled, edits };
}

/** The transaction the binding of `key` dispatches. A declined key must dispatch nothing. */
function runKey(state: EditorState, key: string) {
  const { handled, edits } = tryKey(state, key);
  assert.equal(edits.length, handled ? 1 : 0, key);
  return edits[0];
}

/** Whether Enter at the `|` makes the editor parse more of `doc`. */
function parsesOnEnter(doc: string): boolean {
  const state = EditorState.create({
    doc: doc.replace('|', ''),
    selection: { anchor: doc.indexOf('|') },
    extensions: abap(),
  });
  assert.ok(syntaxTree(state).length < state.doc.length);
  tryKey(state, 'Enter');
  return syntaxTree(state.update({}).state).length > syntaxTree(state).length;
}

/** What Mod-/ does to the lines from `from` on, with a clock that lets no parse end. */
function commentUnparsed(t: TestContext, state: EditorState, from: string) {
  const anchor = state.doc.toString().indexOf(from);
  const selected = state.update({ selection: { anchor, head: state.doc.length } }).state;
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 1000));
  const { handled, edits } = tryKey(selected, 'Mod-/');
  t.mock.restoreAll();
  return { handled, text: edits.map((edit) => edit.newDoc.sliceString(anchor)) };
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

/** The validFor test of the completion at the end of `doc`. */
function reuseTest(doc: string): (typed: string) => boolean {
  const result = completeAt(stateOf(doc), doc.length, true);
  return result?.validFor as (typed: string) => boolean;
}

describe('codemirror-lang-abap', () => {
  it("asks again when the keywords' case changes", () => {
    // `I` offers IF: `If` would offer `if`, and deleting back to `I` IF again.
    const upper = reuseTest('I');
    assert.equal(upper('IF'), true);
    assert.equal(upper('If'), false);
    const lower = reuseTest('If');
    assert.equal(lower('if'), true);
    assert.equal(lower('I'), false);
    // A configured case does not follow what is typed.
    const result = abapCompletionSource('upper')(new CompletionContext(stateOf('I'), 1, true));
    const validFor = result?.validFor as (typed: string) => boolean;
    assert.equal(validFor('If'), true);
  });

  it('asks again once a dash selects a component, not when it continues a keyword', () => {
    const doc = 'DATA ls TYPE t.\nls';
    assert.equal(reuseTest(doc)('ls'), true);
    assert.equal(reuseTest(doc)('ls-'), false);
    assert.equal(reuseTest('DATA ls TYPE t.\nmo')('move-c'), true);
  });

  it('offers the members of interfaces that include themselves or each other', () => {
    const doc = [
      'INTERFACE lif. INTERFACES lif. METHODS a. ENDINTERFACE.',
      'INTERFACE lif1. INTERFACES lif2. METHODS b. ENDINTERFACE.',
      'INTERFACE lif2. INTERFACES lif1. METHODS c. ENDINTERFACE.',
      'DATA: lo TYPE REF TO lif, lo1 TYPE REF TO lif1.',
      '',
    ].join('\n');
    assert.deepEqual(labelsAt(`${doc}lo->`), new Set(['a']));
    assert.deepEqual(labelsAt(`${doc}lo1->`), new Set(['b', 'lif2~c']));
  });

  it('reads declarations past comments and pragmas between their tokens', () => {
    const doc = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS: one, " note',
      '      two ##NEEDED,',
      '      three IMPORTING iv " note',
      '        TYPE REF TO lcl.',
      'ENDCLASS.',
      'DATA lo ##NEEDED TYPE REF TO lcl.',
      '',
    ].join('\n');
    assert.deepEqual(labelsAt(`${doc}lo->`), new Set(['one', 'two', 'three']));
    const global = labelsAt(`${doc}x = `);
    for (const name of ['one', 'two', 'three', 'lo']) assert.ok(global.has(name), name);
    const inside = `${doc}CLASS lcl IMPLEMENTATION.\n  METHOD three.\n    iv->`;
    assert.deepEqual(labelsAt(inside), new Set(['one', 'two', 'three']));
  });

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

  it('finds a closer followed by a pragma or comment', () => {
    for (const end of ['ENDIF ##NEEDED.', 'ENDIF " note\n.', 'ENDIF. " note']) {
      const doc = `IF a = 1.\n  b = 1.\n${end}`;
      const state = stateOf(doc);
      assert.equal(foldText(state, 1), '\n  b = 1.\n', end);
      const match = matchBrackets(state, 0, 1);
      assert.equal(match?.matched, true, end);
      assert.equal(match.end && state.sliceDoc(match.end.from, match.end.to), 'ENDIF', end);
      assert.equal(press('Enter', `IF a = 1.|\n${end}`), null, end);
    }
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

  it('reindents a line that a block word starts at each blank and at its period', () => {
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
      'class c definition ',
      '  GET node LATE.',
      '  )',
      ']',
    ]) {
      assert.ok(pattern.test(line), line);
    }
    for (const line of [
      '  ENDIF',
      '  ENDIF. x = 1',
      '  FORM f. x = 1.',
      '  WHEN 1',
      'endif_flag',
      '  elsewhere',
      'endloop_x.',
      '  cleanup(',
      '  endif-',
      'class-',
      // END closes a block together with OF only.
      '  end = 1.',
      '  x = 1.',
    ]) {
      assert.ok(!pattern.test(line), line);
    }
  });

  it('lays code out while it is typed as the pretty printer does afterwards', (t) => {
    const doc = [
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    TYPES:',
      '      BEGIN OF s,',
      '        a TYPE i,',
      '        BEGIN OF u,',
      '          b TYPE i,',
      '        END  OF u,',
      '      END OF s,',
      '      t TYPE i.',
      '    DATA: BEGIN OF d,',
      '            a TYPE i,',
      '          END OF d.',
      '    TYPES BEGIN OF p.',
      '    TYPES a TYPE i.',
      '    TYPES END OF p.',
      '  PRIVATE SECTION.',
      '    METHODS m.',
      'ENDCLASS.',
      'CLASS c IMPLEMENTATION.',
      '  METHOD m.',
      '    TRY.',
      '        IF a = 1.',
      '          x = f(',
      '            a = lt[',
      '              1',
      '            ]',
      '          ).',
      '        ELSEIF b = 1.',
      '          LOOP AT lt INTO ls.',
      '            x = 1.',
      '          ENDLOOP.',
      '        ELSE.',
      '          x = 2.',
      '        ENDIF.',
      '      CATCH cx.',
      '        CASE a.',
      '          WHEN 1.',
      '            x = 1.',
      '          WHEN OTHERS.',
      '            x = 2.',
      '        ENDCASE.',
      '      CLEANUP.',
      '        x = 3.',
      '    ENDTRY.',
      '  ENDMETHOD.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  x = 1.',
      'AT SELECTION-SCREEN.',
      '  x = 2.',
      'GET spfli.',
      '  GET TIME STAMP FIELD ts.',
      'GET spfli LATE.',
      '  x = 2.',
      'CLASS d DEFINITION INHERITING FROM c.',
      'ENDCLASS.',
      'CLASS d IMPLEMENTATION.',
      '  METHOD a.',
      '    INTERFACE i LOAD.',
      '  METHOD b.',
      '    x = 2.',
      'FORM e.',
      '  IF a = 1.',
      '    x = 3.',
      'FORM f USING a.',
      '  x = 3.',
      'ENDFORM.',
      'DEFINE d.',
      '  DO &1 TIMES.',
      '    x = &2.',
      '  ENDDO.',
      'END-OF-DEFINITION.',
    ].join('\n');
    assert.equal(typeText(t, doc.replaceAll(/^ +/gmu, '')), doc);
    assert.equal(reindent(doc), doc);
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

  it('keeps branch, section and event indentation after trailing comments', () => {
    const cases: [string, number, number][] = [
      ['START-OF-SELECTION.\n  x = 1.\n" note\n', 4, 2],
      ['CLASS c DEFINITION.\n  PUBLIC SECTION.\n    DATA a TYPE i.\n" note\n\nENDCLASS.', 5, 4],
      ['CASE a.\n  WHEN 1.\n    b = 1.\n" note\n\n  WHEN 2.\nENDCASE.', 5, 4],
    ];
    for (const [doc, line, expected] of cases) {
      const state = stateOf(doc);
      assert.equal(getIndentation(state, state.doc.line(line).from), expected, doc);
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
      // In a block without its END, also before the next one.
      ['CASE a.\n  WHEN 1.', 'WHEN 1.', 4],
      ['TRY.\n  CATCH cx.\n    x = 1.', 'x = 1.', 4],
      ['CLASS c IMPLEMENTATION.\n  METHOD m.\n    IF a.\n      x = 1.\n  METHOD n.', 'x = 1.', 6],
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
    // A `*` that Enter moves to a line of its own is a multiplication, not a comment.
    assert.equal(enterIndent('METHOD m.\n  lv = 2 |* 3.\nENDMETHOD.'), 4);
    assert.equal(enterIndent('lv = 2\n  |* 3.'), 2);
  });

  it('continues a statement after a trailing comment', () => {
    assert.equal(enterIndent('METHOD m.\n  x = 1 " c|\nENDMETHOD.'), 4);
    assert.equal(enterIndent('METHOD m.\n  x = 1 ##NEEDED|\nENDMETHOD.'), 4);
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
      'loop:keyword',
      'end-of-definition:keyword',
      'string:type',
      'condense:function',
      'gamma_lower:function',
      'abap_true:constant',
    ]) {
      assert.ok(result.labels.includes(label), label);
    }
    // The word being typed is no declared name.
    assert.ok(!result.labels.includes('lv:variable'));
    assert.ok(result.options.some((o) => o.label === 'try' && o.apply));
    assert.ok(complete("x = 'ab") === null);
    assert.ok(complete('" note') === null);
    assert.ok(complete('x = |te') === null);
    assert.ok(complete('x = |{ lv'));
    assert.ok(complete('x = 1. ') === null);
    assert.ok(complete('x = 1. ', true));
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
    const result = completeAt(stateOf(doc), pos, false);
    assert.ok(result);
    const labels = new Set(result.options.map((o) => o.label));
    assert.ok(labels.has('lv_in_b'));
    assert.ok(labels.has('gv_count'));
    assert.ok(!labels.has('lv_in_a'));
    const shadowing = doc.replace('DATA(lv_in_b)', 'DATA(gv_count)');
    const shadowPos = shadowing.indexOf('x = lv') + 'x = lv'.length;
    const shadowed = completeAt(stateOf(shadowing), shadowPos, false);
    assert.equal(shadowed?.options.filter((o) => o.label === 'gv_count').length, 1);
    assert.ok(completeAt(stateOf(String.raw`x = |a\n`), 8, true) === null);
  });

  it('offers each snippet as code that parses into its block, statement or expression', () => {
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
      ['READ', 'TABLE ... INTO DATA( )', 'Statement'],
      ['CLASS', 'definition and implementation', 'ClassBlock ClassBlock'],
      ['METHODS', 'IMPORTING ... RETURNING', 'Statement'],
      ['FORM', 'subroutine', 'FormBlock'],
      ['CALL', 'FUNCTION ... EXPORTING', 'Statement'],
      ['DATA', 'declaration', 'Statement'],
      ['DATA', '( ) inline declaration', 'Statement'],
      ['TYPES', 'BEGIN OF ... END OF', 'Statement'],
      ['VALUE', '#( ) constructor', 'Statement'],
      ['COND', '#( ) constructor', 'Statement'],
      ['SWITCH', '#( ) constructor', 'Statement'],
    ];
    assert.deepEqual(
      abapSnippets.map((o) => [o.label, o.detail, o.type]),
      expected.map(([label, detail]) => [label, detail, 'keyword']),
    );
    for (const [i, option] of abapSnippets.entries()) {
      const code = expand(option);
      // Constructor expressions go on the right of an assignment.
      assert.equal(parsedTops(code), expected[i]?.[2], code);
      assert.ok(code.startsWith(option.label), code);
      if (expected[i]?.[1] === '/ ELSE block') assert.match(code, /\nELSE\./u);
      if (option.label === 'TRY') assert.match(code, /\n {2}CATCH /u);
    }
    // In lower case they parse the same.
    const lower = complete('l', true)?.options.filter((o) => o.apply) ?? [];
    assert.equal(lower.length, abapSnippets.length);
    for (const [i, option] of lower.entries()) {
      assert.equal(parsedTops(expand(option)), expected[i]?.[2], option.label);
    }
    // The pretty printer layout: parameters and components one and two units in.
    const methods = expand(abapSnippets.find((o) => o.label === 'METHODS') as Completion);
    assert.equal(
      methods,
      'METHODS name\n  IMPORTING\n    input TYPE input_type\n  RETURNING\n    VALUE(result) TYPE result_type.',
    );
    const types = expand(abapSnippets.find((o) => o.label === 'TYPES') as Completion);
    assert.equal(
      types,
      'TYPES: BEGIN OF name,\n         component TYPE type,\n       END OF name.',
    );
  });

  it('moves through snippet fields in typing order, a repeated name edited once', () => {
    const pair = abapSnippets.find((o) => o.detail === 'definition and implementation');
    assert.ok(pair);
    const state = applied(pair, true);
    const doc = state.doc.toString();
    // The first field selected is the class name; editing it changes both of its places.
    const range = state.selection.ranges;
    assert.deepEqual(
      range.map((r) => doc.slice(r.from, r.to)),
      ['name', 'name'],
    );
    assert.ok(range[0] && range[1] && range[0].from < range[1].from);
  });

  it('offers every keyword once, block words written as in code', () => {
    const result = complete('X', true);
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
    for (const [word, more] of [
      ['<fs', 'x'],
      ['/scwm/cl', 'x'],
      ['%con', 'x'],
      ['$tmp', 'x'],
      ['CLASS-DA', 'T'],
    ]) {
      const doc = `x = ${word}`;
      assert.equal(complete(doc)?.from, 4, doc);
      assert.ok(reuseTest(doc)(`${word}${more}`), word);
    }
    const valid = reuseTest('x = a');
    assert.ok(!valid('a b'));
    assert.ok(!valid('a('));
    assert.ok(!valid('a<'));
    assert.ok(complete('x = 1 ##NEED') === null);
    // A component of a structure the document does not type: nothing to offer.
    assert.ok(complete('x = ls-com', true) === null);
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
      'lv_y = lv_z.',
      '',
    ].join('\n');
    const top = labelsAt(doc, 'x = lv'.length);
    const end = labelsAt(doc);
    for (const labels of [top, end]) {
      assert.ok(labels.has('lv_global'));
      for (const local of ['lv_form', 'lv_function', 'lv_module', 'lv_y', 'lv_z']) {
        assert.ok(!labels.has(local), local);
      }
    }
    assert.ok(labelsAt(doc, doc.indexOf('ENDFUNCTION')).has('lv_function'));
    assert.ok(labelsAt(doc, doc.indexOf('ENDMODULE')).has('lv_module'));
    assert.ok(labelsAt(doc, doc.indexOf('ENDFORM')).has('lv_form'));
    assert.ok(!labelsAt(doc, doc.indexOf('FORM f.')).has('lv_form'));
    const options = completeAt(stateOf(doc), doc.length, true)?.options;
    assert.ok(options?.length);
    assert.ok(options.every((o) => typeof o.label === 'string' && o.label !== ''));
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
    assert.ok(labels.has('p_x'));
    // Parameters and attributes belong to their class, components to their structure.
    for (const name of ['comp', 'ty', 'c', 'm', 'x', 'i', '(rv)', 'iv_in', 'mv']) {
      assert.ok(!labels.has(name), name);
    }
    const inClass = labelsAt(doc, doc.indexOf('ENDCLASS'));
    for (const name of ['mv', 'm']) assert.ok(inClass.has(name), name);
  });

  it('completes classes, methods, forms, interfaces, types and constants with their types', () => {
    const doc = [
      'INTERFACE lif.',
      '  METHODS if_run.',
      'ENDINTERFACE.',
      'CLASS lcl_later DEFINITION DEFERRED.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif.',
      '    ALIASES run_alias FOR lif~if_run.',
      '    METHODS run IMPORTING iv_in TYPE i.',
      '    CLASS-METHODS create.',
      '    EVENTS changed.',
      '    TYPES ty_id TYPE i.',
      '    CONSTANTS c_max TYPE i VALUE 9.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA lv_local TYPE i.',
      '  ENDMETHOD.',
      '  METHOD lif~if_run.',
      '  ENDMETHOD.',
      'ENDCLASS.',
      'FORM do_it USING p_untyped VALUE(p_value) CHANGING p_typed TYPE i RAISING cx_a cx_b.',
      '  DATA lv_form TYPE i.',
      'ENDFORM.',
      'FUNCTION z_func.',
      'ENDFUNCTION.',
      'MODULE status_0100 OUTPUT.',
      'ENDMODULE.',
      'x = ',
    ].join('\n');
    const labels = new Set(complete(doc, true)?.labels);
    for (const label of [
      'lif:interface',
      'if_run:method',
      'lcl_later:class',
      'lcl:class',
      'run:method',
      'create:method',
      'do_it:function',
      'z_func:function',
      'status_0100:function',
    ]) {
      assert.ok(labels.has(label), label);
    }
    // Locals, FORM parameters and class members stay in their procedure or class; the RAISING
    // list holds no parameters.
    for (const name of ['lv_local', 'lv_form', 'p_untyped', 'p_typed', 'p_value', 'iv_in']) {
      assert.ok(!labels.has(`${name}:variable`), name);
    }
    for (const name of ['changed', 'run_alias', 'ty_id', 'c_max']) {
      assert.ok(![...labels].some((label) => label.startsWith(`${name}:`)), name);
    }
    const method = completeAt(stateOf(doc), doc.indexOf('ENDMETHOD'), true)?.options.map(
      (o) => `${o.label}:${o.type}`,
    );
    for (const label of [
      'changed:event',
      'run_alias:method',
      'ty_id:type',
      'c_max:constant',
      'iv_in:variable',
      'create:method',
      'lv_local:variable',
    ]) {
      assert.ok(method?.includes(label), label);
    }
    const form = labelsAt(doc, doc.indexOf('ENDFORM'));
    for (const name of ['p_untyped', 'p_value', 'p_typed', 'lv_form', 'do_it']) {
      assert.ok(form.has(name), name);
    }
    for (const name of ['cx_a', 'cx_b', 'lv_local']) assert.ok(!form.has(name), name);
    assert.ok(labelsAt(doc, doc.indexOf('ENDMETHOD')).has('lv_local'));
  });

  it('completes structures, sized and untyped data, selection parameters and ranges', () => {
    const doc = [
      'DATA: BEGIN OF ls_s,',
      '        comp TYPE i,',
      '      END OF ls_s.',
      'CONSTANTS: BEGIN OF c_s,',
      '             one TYPE i VALUE 1,',
      '           END OF c_s.',
      'TYPES: BEGIN OF ty_s, a TYPE i, END OF ty_s.',
      'DATA lv_len(10) TYPE c.',
      'DATA lv_untyped.',
      'DATA: lv_a, lv_b TYPE i.',
      'PARAMETERS p_size(10).',
      'SELECT-OPTIONS s_date FOR sy-datum.',
      'RANGES r_id FOR lv_a.',
      'FIELD-SYMBOLS <ls_any> TYPE any.',
      'x = ',
    ].join('\n');
    const labels = new Set(complete(doc, true)?.labels);
    for (const label of [
      'ls_s:variable',
      'c_s:constant',
      'ty_s:type',
      'lv_len:variable',
      'lv_untyped:variable',
      'lv_a:variable',
      'lv_b:variable',
      'p_size:variable',
      's_date:variable',
      'r_id:variable',
      '<ls_any>:variable',
    ]) {
      assert.ok(labels.has(label), label);
    }
    for (const name of ['c', 'datum', 'any']) assert.ok(!labels.has(`${name}:variable`), name);
    // Components are names only after their structure's.
    for (const name of ['comp', 'one', 'a']) assert.ok(!labelsAt(doc).has(name), name);
  });

  it('completes the components of structures declared over several statements', () => {
    const doc = [
      'DATA BEGIN OF ls.',
      'DATA foo TYPE i.',
      'DATA BEGIN OF sub.',
      'DATA deep TYPE i.',
      'DATA END OF sub.',
      'DATA bar TYPE i.',
      'DATA END OF ls.',
      'TYPES BEGIN OF ty.',
      'INCLUDE TYPE ty_base.',
      'TYPES: one TYPE i,',
      '       two TYPE i.',
      'TYPES END OF ty.',
      'DATA lt TYPE ty.',
      '',
    ].join('\n');
    assert.deepEqual(labelsAt(`${doc}ls-`), new Set(['foo', 'sub', 'bar']));
    assert.deepEqual(labelsAt(`${doc}ls-sub-`), new Set(['deep']));
    assert.deepEqual(labelsAt(`${doc}lt-`), new Set(['one', 'two']));
    const names = labelsAt(`${doc}x = `);
    for (const name of ['ls', 'ty', 'lt']) assert.ok(names.has(name), name);
    for (const name of ['foo', 'sub', 'deep', 'bar', 'one', 'two'])
      assert.ok(!names.has(name), name);
  });

  it('does not read MESSAGE ... TYPE or CREATE OBJECT ... TYPE as declarations', () => {
    const labels = labelsAt(
      "MESSAGE lv_msg TYPE 'E'.\nCREATE OBJECT lo_obj TYPE zcl_x.\nCREATE DATA lr_data TYPE i.\nx = ",
    );
    for (const name of ['lv_msg', 'lo_obj', 'lr_data', 'zcl_x']) assert.ok(!labels.has(name), name);
  });

  it('completes the members of classes and the components of structures the document declares', () => {
    const before = [
      'TYPES: BEGIN OF ty_line,',
      '         id TYPE i,',
      '         BEGIN OF sub,',
      '           deep TYPE string,',
      '         END OF sub,',
      '       END OF ty_line,',
      '       ty_tab TYPE STANDARD TABLE OF ty_line WITH DEFAULT KEY.',
      'INTERFACE lif.',
      '  METHODS if_m.',
      '  CONSTANTS c_if TYPE i VALUE 1.',
      'ENDINTERFACE.',
      'CLASS lcl_base DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA mv_base TYPE i.',
      '    METHODS base_m.',
      'ENDCLASS.',
      'CLASS lcl DEFINITION INHERITING FROM lcl_base.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif.',
      '    CLASS-METHODS create RETURNING VALUE(ro) TYPE REF TO lcl.',
      '    METHODS run IMPORTING it_rows TYPE ty_tab.',
      '    DATA mo_next TYPE REF TO lcl.',
      '    CLASS-DATA gv_count TYPE i.',
      '    CONSTANTS c_max TYPE i VALUE 9.',
      '    TYPES ty_id TYPE i.',
      '    EVENTS changed.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA lo TYPE REF TO lcl.',
      '    DATA ls_line TYPE ty_line.',
      '    DATA(lo_new) = NEW lcl( ).',
      '    LOOP AT it_rows INTO DATA(ls_row).',
      '    ENDLOOP.',
      '    LOOP AT it_rows ASSIGNING FIELD-SYMBOL(<ls_row>).',
      '    ENDLOOP.',
      '    ',
    ].join('\n');
    const after = '\n  ENDMETHOD.\nENDCLASS.';
    /** The `label:type` options after `text`, typed (not explicitly) inside the method. */
    const at = (text: string) => {
      const doc = `${before}${text}${after}`;
      const state = stateOf(doc);
      const result = completeAt(state, before.length + text.length, false);
      return result && new Set(result.options.map((o) => `${o.label}:${o.type}`));
    };
    const instance = [
      'run:method',
      'create:method',
      'mo_next:property',
      'gv_count:property',
      'c_max:constant',
      'mv_base:property',
      'base_m:method',
      'lif~if_m:method',
      'lif~c_if:constant',
    ];
    for (const text of ['me->', 'lo->', 'lo_new->', 'me->mo_next->', 'lcl=>create( )->x']) {
      const options = at(text);
      for (const label of instance) assert.ok(options?.has(label), `${text} ${label}`);
      // No keyword; a type only after `=>`, an event after no selector.
      for (const label of ['IF:keyword', 'ty_id:type', 'changed:event']) {
        assert.ok(!options?.has(label), `${text} ${label}`);
      }
    }
    assert.deepEqual(
      at('lcl=>'),
      new Set([
        'create:method',
        'gv_count:property',
        'c_max:constant',
        'ty_id:type',
        'lif~c_if:constant',
      ]),
    );
    assert.deepEqual(at('super->'), new Set(['mv_base:property', 'base_m:method']));
    assert.deepEqual(at('lif~'), new Set(['if_m:method', 'c_if:constant']));
    assert.deepEqual(at('lo->lif~'), new Set(['if_m:method', 'c_if:constant']));
    for (const text of ['ls_line-', 'ls_row-', '<ls_row>-', 'ls_line-i']) {
      assert.deepEqual(at(text), new Set(['id:property', 'sub:property']), text);
    }
    assert.deepEqual(at('ls_line-sub-'), new Set(['deep:property']));
    for (const text of ['lx_unknown->', 'zcl_unknown=>', 'ls_line-id-', 'lo-', 'get( )->', 'sy-']) {
      assert.equal(at(text), null, text);
    }
    // Inside the method: its parameters and the members of its class and superclass.
    const names = at('x = i');
    for (const label of [
      'it_rows:variable',
      'mo_next:property',
      'mv_base:property',
      'lo:variable',
    ]) {
      assert.ok(names?.has(label), label);
    }
  });

  it('gives the selector chain before the cursor', () => {
    assert.deepEqual(path('x = lo_obj->attr-co'), {
      path: ['lo_obj', '->', 'attr', '-'],
      name: 'co',
    });
    assert.deepEqual(path('x = zcl_x=>'), { path: ['zcl_x', '=>'], name: '' });
    assert.deepEqual(path('x = <ls>-'), { path: ['<ls>', '-'], name: '' });
    assert.deepEqual(path('x = /ns/cl=>m'), { path: ['/ns/cl', '=>'], name: 'm' });
    assert.deepEqual(path('x = lv'), { path: [], name: 'lv' });
    assert.deepEqual(path('x = '), { path: [], name: '' });
    assert.deepEqual(path('CLASS-DA'), { path: [], name: 'CLASS-DA' });
    assert.deepEqual(path('END-OF-SEL'), { path: [], name: 'END-OF-SEL' });
    assert.deepEqual(path('x = get( )->a'), { path: ['get( )', '->'], name: 'a' });
    assert.deepEqual(path("x = lcl=>m( iv = '->' )->n( )-"), {
      path: ['lcl', '=>', 'm( )', '->', 'n( )', '-'],
      name: '',
    });
    assert.deepEqual(path('x = NEW lcl( )->'), { path: ['NEW lcl( )', '->'], name: '' });
    assert.deepEqual(path('x = VALUE lcl=>ty( a = 1 )-sub-co'), {
      path: ['VALUE lcl=>ty( )', '-', 'sub', '-'],
      name: 'co',
    });
    assert.deepEqual(path('x = lt[ 1 ]-'), { path: ['lt[ ]', '-'], name: '' });
    assert.deepEqual(path('x = lt[ 1 ]-co'), { path: ['lt[ ]', '-'], name: 'co' });
    assert.deepEqual(path('x = lo->items[ key = val ]-sub-'), {
      path: ['lo', '->', 'items[ ]', '-', 'sub', '-'],
      name: '',
    });
    assert.deepEqual(path('x = lo->get_tab( )[ 1 ]-co'), {
      path: ['lo', '->', 'get_tab( )[ ]', '-'],
      name: 'co',
    });
    assert.equal(path('x = lt[]-'), null);
  });

  it('gives no path that starts before what matchBefore reads', () => {
    // matchBefore reads the last 250 characters of the line: this path starts earlier.
    assert.equal(path(`lo->${'abcdefghij-'.repeat(23)}x`), null);
    const name = 'a'.repeat(246);
    assert.deepEqual(path(`x = ${name}->bb`), { path: [name, '->'], name: 'bb' });
    assert.deepEqual(path(`${name}->bb`), { path: [name, '->'], name: 'bb' });
  });

  it('completes the names of a procedure left open at the end of the document', () => {
    assert.ok(labelsAt('METHOD m.\n  DATA lv_open TYPE i.\n  x = lv').has('lv_open'));
  });

  it('does not offer a name while it is being declared or already typed in full', () => {
    assert.ok(!labelsAt('DATA lv_new').has('lv_new'));
    assert.ok(!labelsAt('DATA lv_new TYPE i.\nx = lv_new').has('lv_new'));
  });

  it('offers nothing while the name of an inline declaration is typed', () => {
    for (const doc of [
      'DATA(fo',
      'DATA(',
      'x = 1.\nFINAL(lv',
      'LOOP AT lt ASSIGNING FIELD-SYMBOL(<ls',
      'SELECT * FROM t INTO TABLE @DATA(lt',
      'READ TABLE lt INTO data(ls',
    ]) {
      assert.ok(complete(doc, true) === null, doc);
    }
    assert.ok(labelsAt('x = zdata(').has('DATA'));
    assert.ok(labelsAt('DATA(lv) = 1.\nx = l').has('lv'));
  });

  it('reads an inline declaration from the tree, in any spacing, but no method named data', () => {
    for (const doc of [
      'DATA( na',
      'DATA(\nna',
      'x = 1.\nFINAL( lv',
      'SELECT * FROM t INTO @DATA( lt',
    ]) {
      assert.ok(complete(doc, true) === null, doc);
    }
    const method = 'DATA lv_name TYPE i.\nx = lo->data( lv';
    assert.ok(labelsAt(method).has('lv_name'));
    assert.ok(labelsAt(method.replace('( lv', '(lv')).has('lv_name'));
    assert.ok(labelsAt('DATA lv_name TYPE i.\nDATA( na ) = lv').has('lv_name'));
    // Past what the editor has parsed, the text before the cursor tells.
    const doc = `${'x = 1.\n'.repeat(50_000)}DATA( na`;
    const state = EditorState.create({ doc, extensions: abap() });
    assert.ok(syntaxTree(state).length < doc.length);
    assert.ok(abapCompletion(new CompletionContext(state, doc.length, true)) === null);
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

  it('folds a block where it is after an edit before it', () => {
    // Blocks long enough to be tree nodes of their own, which an edit elsewhere leaves in the tree.
    const body = '  x = 1.\n'.repeat(15);
    const doc = ['one', 'two', 'three', 'four']
      .map((m) => `METHOD ${m}.\n${body}ENDMETHOD.\n`)
      .join('');
    const before = stateOf(doc);
    assert.equal(foldText(before, 52), `\n${body}`);
    const edited = before.update({ changes: { from: 0, insert: '* note\n' } }).state;
    assert.ok(ensureSyntaxTree(edited, edited.doc.length, 5000));
    assert.equal(foldText(edited.update({}).state, 53), `\n${body}`);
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
      'x = a +\nb.',
      'DATA(\n  lv) = 1.',
      'x = lt[\n      a = 1\n      b = 2 ].',
      'x = |{ a\n      }b|.',
      'METHOD m.\n  TYPES BEGIN OF ty.\n  TYPES a TYPE i.\n  TYPES END OF ty.\nENDMETHOD.',
      'TYPES:\n  BEGIN OF ty.\n    INCLUDE TYPE ty_base.\nTYPES: b TYPE i,\n  END OF ty.',
      'x = |a{\n  b }c|.\ny = f(\n      a = 1\n    )->g( ).',
      'DEFINE m.\n  &1 = f( a = 1\n          b = &2 ).\n  CALL FUNCTION f\n    EXPORTING\n      a = &3.\nEND-OF-DEFINITION.',
      'a = b * c.',
    ];
    for (const doc of docs) assert.equal(reindent(doc), doc);
    // A continuation line moves with its statement's first line, also in a structure with periods.
    assert.equal(
      reindent('METHOD m.\nMETHODS run\n  IMPORTING\n    iv TYPE i.\nENDMETHOD.'),
      'METHOD m.\n  METHODS run\n    IMPORTING\n      iv TYPE i.\nENDMETHOD.',
    );
    assert.equal(
      reindent('TYPES BEGIN OF ty.\n  TYPES: a TYPE i,\n         b TYPE i.\nTYPES END OF ty.'),
      'TYPES BEGIN OF ty.\nTYPES: a TYPE i,\n       b TYPE i.\nTYPES END OF ty.',
    );
  });

  it('indents a branch by its first word, also with a statement behind it', () => {
    const doc = 'CASE a.\n  WHEN 1. x = 1.\n    y = 1.\n\n    z = 1.\nENDCASE.';
    assert.equal(reindent(doc.replaceAll(/^ +/gmu, '')), doc);
  });

  it('lines the words of a block up while a block in it or before it is unclosed', () => {
    for (const lines of [
      ['FORM a.', '  x = 1.', 'FORM b.', '  x = 1.', 'ENDFORM.'],
      ['INTERFACE i.', '  METHODS m.', 'INTERFACE j.', '  METHODS m.', 'ENDINTERFACE.'],
      ['CLASS c DEFINITION.', '  PUBLIC SECTION.', '    METHODS m.', 'CLASS c IMPLEMENTATION.'],
      ['CLASS c IMPLEMENTATION.', '  METHOD m.', '    IF a.', '      x = 1.', '  METHOD n.'],
      ['CLASS c IMPLEMENTATION.', '  METHOD m.', '    x = 1.', 'ENDCLASS.'],
      ['IF a.', '  LOOP AT t.', '    x = 1.', 'ELSE.', '  y = 1.', 'ENDIF.'],
      ['TRY.', '    IF a.', '      x = 1.', '  CATCH cx.', '    y = 1.', 'ENDTRY.'],
      ['CASE a.', '  WHEN 1.', '    IF b.', '      x = 1.', '  WHEN 2.', 'ENDCASE.'],
      ['IF a.', '  LOOP AT t.', '    DO.', '      x = 1.', 'ENDIF.', 'y = 1.'],
      ['FORM a.', '  IF a.', '    x = 1.', '    " c', 'FORM b.'],
    ]) {
      const doc = lines.join('\n');
      assert.equal(reindent(doc.replaceAll(/^ +/gmu, '')), doc);
      assert.equal(reindent(doc.replaceAll(/^/gmu, '     ')), doc);
    }
  });

  it('reindents a line left of its statement as a new line there', () => {
    const cases = [
      ['x = 1 +\n2.', 'x = 1 +\n    2.'],
      ['x = f( a = 1\nb = 2\n).', 'x = f( a = 1\n         b = 2\n       ).'],
      ['x = f(\na = 1\n).', 'x = f(\n    a = 1\n  ).'],
      ['x = lt[ a = 1\nb = 2\n].', 'x = lt[ a = 1\n          b = 2\n        ].'],
      ['x = |a{ b\n+ 1\n}c|.', 'x = |a{ b\n          + 1\n        }c|.'],
      [
        'DATA: BEGIN OF s,\na TYPE i,\nEND OF s.',
        'DATA: BEGIN OF s,\n          a TYPE i,\n        END OF s.',
      ],
    ];
    for (const [doc, expected] of cases) {
      assert.equal(
        reindent(`METHOD m.\n  ${doc}\nENDMETHOD.`),
        `METHOD m.\n  ${expected}\nENDMETHOD.`,
      );
    }
  });

  it('starts each part of a structure with periods in between where the first one starts', () => {
    assert.equal(
      reindent(
        'METHOD m.\n  TYPES BEGIN OF s.\n    TYPES include TYPE i.\nINCLUDE TYPE t.\n TYPES END OF s.\nENDMETHOD.',
      ),
      'METHOD m.\n  TYPES BEGIN OF s.\n  TYPES include TYPE i.\n          INCLUDE TYPE t.\n  TYPES END OF s.\nENDMETHOD.',
    );
    for (const doc of [
      'TYPES BEGIN OF s.|\nTYPES END OF s.',
      'TYPES BEGIN OF s. " c|\nTYPES END OF s.',
      'TYPES BEGIN OF s.\nTYPES a TYPE i.|',
      'DATA: BEGIN OF s,\n        a TYPE i. " c|',
    ]) {
      assert.equal(enterIndent(doc), 0, doc);
    }
  });

  it('goes on with a statement in a structure as with one outside', () => {
    const start = 'FORM f.\n  DATA: BEGIN OF s.\n          INCLUDE TYPE t.\n';
    const end = '\n  DATA: END OF s.';
    const cases: [string, number][] = [
      ['DATA: a TYPE i,|', 8],
      ['DATA: a TYPE i,\n        b TYPE i,|', 8],
      ['DATA a|', 4],
      ['DATA a TYPE i.|', 2],
      ['DATA: BEGIN OF u,|\n        END OF u.', 10],
      ['DATA: BEGIN OF u,\n          b TYPE i,\n        END OF u,|', 8],
    ];
    for (const [line, expected] of cases) {
      // The structure may lack its END OF while it is typed.
      for (const rest of [end, ''])
        assert.equal(enterIndent(`${start}  ${line}${rest}\nENDFORM.`), expected, line + rest);
    }
    assert.equal(enterIndent(`${start}  DATA: END OF s,|\nENDFORM.`), 8);
    assert.equal(enterIndent('FORM f.\n  DATA: BEGIN OF s,|\nENDFORM.'), 10);
    assert.equal(enterIndent('FORM f.\n  DATA BEGIN OF s.|\nENDFORM.'), 2);
    // Its END OF ends the structure before the comma, and its DATA may be missing too.
    assert.equal(enterIndent('DATA: BEGIN OF s,\n        a TYPE i,\n      END OF s|'), 6);
    assert.equal(enterIndent('BEGIN OF s,\n      a TYPE i,|'), 2);
  });

  it('leaves the lines of native SQL where they are', (t) => {
    const amdp = 'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.';
    for (const [header, closer] of [
      ['EXEC SQL.', 'ENDEXEC.'],
      [amdp, 'ENDMETHOD.'],
    ]) {
      // The blanks before `b` are part of a literal.
      const body = "\n      IF :a = 1 THEN\n x = 'a\n   b';\n        ELSE\n  \" note\n  \n    )\n";
      assert.equal(reindent(`  ${header}${body}    ${closer}`), `${header}${body}${closer}`);
      // Enter starts each line one level in. Typing `ELSE ` or `)` behind more blanks keeps them.
      const typed = ['SELECT', '  CASE', '    WHEN a THEN 1', '    ELSE 2', '  )', '  END IF;'];
      assert.equal(
        typeText(t, `${header}\n${typed.join('\n')}\n${closer}`),
        `${header}\n  ${typed.join('\n  ')}\n${closer}`,
      );
    }
    const macro =
      'DEFINE m.\n  EXEC SQL.\n        SELECT 1\n   FROM t\n  ENDEXEC.\nEND-OF-DEFINITION.';
    assert.equal(reindent(macro), macro);
  });

  it('goes on with an unfinished statement on a blank line only', () => {
    const doc = 'IF a = 1.\n  x = 1\nENDIF.';
    assert.equal(reindent(doc), doc);
    const state = stateOf('IF a = 1.\n  x = 1\n  \nENDIF.');
    assert.equal(getIndentation(state, state.doc.line(3).from), 4);
    // There is none before the first one.
    for (const text of ['', '\nx = 1.']) assert.equal(getIndentation(stateOf(text), 0), 0);
  });

  it('indents a new continuation line in the pretty printer layout', () => {
    const cases: [string, number][] = [
      ['DATA: a TYPE i,|', 6],
      ['DATA: |a TYPE i.', 2],
      ['x = f( a|', 7],
      ['x = lt[ a|', 8],
      ['TYPES: BEGIN OF ty,|', 9],
      ['TYPES: BEGIN OF ty,\n         a TYPE i,|', 9],
      ['METHODS run|', 2],
      ['METHODS run\n  IMPORTING|', 4],
      ['METHODS run\n  IMPORTING\n    iv TYPE i|', 4],
      ['METHODS run\n  IMPORTING  |', 4],
      ['METHODS run\n  IMPORTING iv TYPE i EXPORTING|', 2],
      ['x = a| + b.', 2],
      ['x =\ny|', 0],
      ['METHOD m.\n  x = a +|\nENDMETHOD.', 4],
      ['CLASS c DEFINITION.\n  PUBLIC SECTION.\n    METHODS run|\nENDCLASS.', 6],
      ['CLASS c DEFINITION.\n  PUBLIC SECTION.\n    METHODS run.|\nENDCLASS.', 4],
      // A comment or a blank line does not tell where the code goes on.
      ['METHOD m.\n  TYPES:\n* c|\nENDMETHOD.', 4],
      ['METHOD m.\n  TYPES: a TYPE i,\n* c\n\n|\nENDMETHOD.', 9],
      ['METHOD m.\n  CALL FUNCTION f\n    EXPORTING\n* c\n" c|\nENDMETHOD.', 6],
      ['METHOD m.\n  x = 1\n* c|\n* c\n    + 2.\nENDMETHOD.', 4],
      ['x = 1\n|\n  + 2.', 2],
    ];
    for (const [doc, expected] of cases) assert.equal(enterIndent(doc), expected, doc);
  });

  it('nests the blocks of a macro body using the ABAP grammar', () => {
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
    assert.equal(enterIndent('DEFINE m.\n  IF &1 = 1. " note|\nEND-OF-DEFINITION.'), 4);
    assert.equal(enterIndent('DEFINE m.\n  IF &1 = 1. ENDIF.|\nEND-OF-DEFINITION.'), 2);
  });

  it('reindents a long macro body or statement in time comparable to a method body', () => {
    // Relative to the same lines in a METHOD, so slow machines pass too: reading the macro or the
    // statement again for each line measured about 60x to 100x for 4000 lines, once about 2x.
    const body = 'IF &1 = 1.\nx = 1.\ny = 2.\nENDIF.\n'.repeat(1000);
    const method = `METHOD m.\n${body}ENDMETHOD.`;
    const baseline = Math.max(reindentTime(method), 5);
    for (const doc of [
      `DEFINE m.\n${body}END-OF-DEFINITION.`,
      `DATA: ${'a TYPE i,\n'.repeat(4000)}b TYPE i.`,
    ]) {
      const ratio = reindentTime(doc) / baseline;
      assert.ok(ratio < 20, `${ratio.toFixed(0)}x for ${doc.slice(0, 8)}`);
    }
  });

  it('leaves read-only documents unchanged on Enter, comment toggling and formatting', () => {
    const doc = 'if x.';
    const state = EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [abap(), EditorState.readOnly.of(true)],
    });
    const view = {
      state,
      dispatch() {
        assert.fail('unexpected edit');
      },
    };
    for (const key of ['Enter', 'Mod-/']) {
      const binding = state
        .facet(keymap)
        .flat()
        .find((b) => b.key === key);
      assert.equal(binding?.run?.(view as unknown as EditorView), false);
    }
    assert.equal(entry.prettyPrint()(view), false);
  });

  it('keeps valid member prefixes and re-queries after punctuation or whitespace', () => {
    const result = complete(
      'CLASS c DEFINITION. PUBLIC SECTION. METHODS run. ENDCLASS. DATA obj TYPE REF TO c. obj->',
      true,
    );
    assert.ok(result?.validFor instanceof RegExp);
    for (const prefix of ['', 'r', 'run', 'if_name~run', '/ns/if_x~m'])
      assert.ok(result.validFor.test(prefix), prefix);
    for (const prefix of ['.run', 'run.', 'a b', 'a->b'])
      assert.ok(!result.validFor.test(prefix), prefix);
  });

  it('labels editing transactions for history and scrolls the edits into view', () => {
    for (const [key, doc, event] of [
      ['Enter', 'IF x.', 'input'],
      ['Mod-/', 'WRITE x.', 'input.comment'],
      ['Mod-/', '*WRITE x.', 'delete.uncomment'],
    ] as const) {
      const state = stateOf(doc).update({ selection: { anchor: doc.length } }).state;
      const edit = runKey(state, key);
      assert.equal(edit?.annotation(Transaction.userEvent), event);
      assert.equal(edit?.scrollIntoView, true);
    }
  });

  it('closes independent headers together but declines overlapping edits or selections', () => {
    const extensions = [abap(), EditorState.allowMultipleSelections.of(true)];
    const doc = 'IF a.\nIF b.';
    const first = EditorSelection.cursor(doc.indexOf('.') + 1);
    const second = EditorSelection.cursor(doc.length);
    const state = parsed(doc, extensions);
    const both = state.update({ selection: EditorSelection.create([first, second]) }).state;
    const edit = runKey(both, 'Enter');
    assert.equal(edit?.newDoc.toString(), 'IF a.\n  \nENDIF.\nIF b.\n  \nENDIF.');
    assert.equal(edit?.state.selection.ranges.length, 2);
    const selected = EditorSelection.range(doc.indexOf('b.'), doc.length);
    const mixed = state.update({ selection: EditorSelection.create([first, selected]) }).state;
    assert.equal(runKey(mixed, 'Enter')?.newDoc.toString(), undefined);
    const line = 'IF a.  ';
    const overlap = parsed(line, extensions).update({
      selection: EditorSelection.create([first, EditorSelection.cursor(line.length)]),
    }).state;
    assert.equal(overlap.selection.ranges.length, 2);
    assert.equal(runKey(overlap, 'Enter')?.newDoc.toString(), undefined);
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
      ['CATCH SYSTEM-EXCEPTIONS a = 1.|', 'CATCH SYSTEM-EXCEPTIONS a = 1.\n  |\nENDCATCH.'],
      ['SELECT * FROM t INTO @DATA(r).|', 'SELECT * FROM t INTO @DATA(r).\n  |\nENDSELECT.'],
      // A comment or pragma after the opening statement stays on its line.
      ['IF a. " check|', 'IF a. " check\n  |\nENDIF.'],
      // The ELSE and the event below are of other blocks.
      ['IF a.|\nIF b.\nELSE.\nENDIF.', 'IF a.\n  |\nENDIF.\nIF b.\nELSE.\nENDIF.'],
      [
        'ENHANCEMENT 1 e.|\nINITIALIZATION.\n  x = 1.',
        'ENHANCEMENT 1 e.\n  |\nENDENHANCEMENT.\nINITIALIZATION.\n  x = 1.',
      ],
      ['LOOP AT t INTO x. ##NEEDED "c|', 'LOOP AT t INTO x. ##NEEDED "c\n  |\nENDLOOP.'],
    ];
    for (const [doc, expected] of cases) assert.equal(press('Enter', doc), expected, doc);
  });

  it('adds the closer of every kind of block, unless it is there and only lacks its period', () => {
    const openers: Record<string, string[]> = {
      ENDCLASS: ['CLASS c DEFINITION.', 'CLASS c IMPLEMENTATION.'],
      ENDINTERFACE: ['INTERFACE i.'],
      ENDMETHOD: ['METHOD m.', 'METHOD m BY DATABASE PROCEDURE.'],
      ENDFORM: ['FORM f.'],
      ENDFUNCTION: ['FUNCTION f.'],
      ENDMODULE: ['MODULE m INPUT.'],
      ENDIF: ['IF a = 1.'],
      ENDCASE: ['CASE a.'],
      ENDLOOP: ['LOOP AT lt INTO ls.'],
      ENDAT: ['LOOP AT lt INTO ls. AT NEW a.'],
      ENDDO: ['DO.'],
      ENDWHILE: ['WHILE a = 1.'],
      ENDTRY: ['TRY.'],
      ENDSELECT: ['SELECT * FROM t INTO ls.'],
      ENDWITH: ['WITH +a AS ( SELECT * FROM t ) SELECT * FROM +a INTO @DATA(ls).'],
      ENDCATCH: ['CATCH SYSTEM-EXCEPTIONS a = 1.'],
      ENDPROVIDE: ['PROVIDE a FROM lt BETWEEN b AND c.'],
      ENDON: ['ON CHANGE OF a.'],
      ENDCHAIN: ['CHAIN.'],
      'END-TEST-SEAM': ['TEST-SEAM s.'],
      'END-TEST-INJECTION': ['TEST-INJECTION s.'],
      ENDENHANCEMENT: ['ENHANCEMENT 1 e.'],
      'END-ENHANCEMENT-SECTION': ['ENHANCEMENT-SECTION s SPOTS e.'],
      'END-OF-DEFINITION': ['DEFINE m.'],
      ENDEXEC: ['EXEC SQL.'],
    };
    // Each closing word of the grammar, but for the END of END OF.
    const closers = parser.nodeSet.types
      .map(({ name }) => name)
      .filter((name) => /^END./u.test(name));
    assert.deepEqual(
      Object.keys(openers).toSorted(),
      closers.map((name) => name.replaceAll('_', '-')).toSorted(),
    );
    for (const [close, headers] of Object.entries(openers)) {
      for (const header of headers) {
        assert.ok(press('Enter', `${header}|`)?.endsWith(`\n${close}.`), header);
        for (const rest of ['', '\n', ' " c', '\nx = 1.']) {
          assert.equal(press('Enter', `${header}|\n${close}${rest}`), null, header + rest);
        }
      }
    }
  });

  it('breaks lines with the configured line separator when Enter adds a closer', () => {
    const doc = 'IF a.';
    const view = {
      state: EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [abap(), EditorState.lineSeparator.of('\r\n')],
      }),
      dispatch(tr: Transaction) {
        this.state = tr.state;
      },
    };
    // Enter parses for at most 50 ms before it adds a closer, which a busy machine may not give.
    assert.ok(ensureSyntaxTree(view.state, view.state.doc.length, 5000));
    const enter = view.state
      .facet(keymap)
      .flat()
      .find((b) => b.key === 'Enter');
    assert.ok(enter?.run?.(view as unknown as EditorView));
    assert.equal(view.state.doc.lines, 3);
    assert.equal(view.state.sliceDoc(), 'IF a.\r\n  \r\nENDIF.');
    assert.equal(view.state.selection.main.head, view.state.doc.line(2).to);
  });

  it('leaves Enter alone where the block is closed or the cursor is elsewhere', () => {
    const docs = [
      'IF x.|\nENDIF.',
      // The closer may still lack its period.
      'IF x.|\nENDIF',
      'IF x.|\nENDIF\ny = 1.',
      // Neither a comment nor text that is no ABAP hides the closer.
      'IF x.|\nENDIF " c\n.',
      'IF x.|\nENDIF \u00a7.',
      'IF a.\n  IF b.|\n  x = 1.\nENDIF.',
      'METHOD m.\n  IF a.|\n  x = 1.\nENDMETHOD.\nENDIF.',
      'IF a.\n  WHILE b.|\nENDIF.\nENDWHILE.',
      'IF x|',
      // The period belongs to the literal, even if a later line completes the header.
      "IF value = 'a.'|",
      "IF value = 'a.'|\nAND ready = 1.",
      'IF x.| y = 1.',
      '|IF x.',
      'IF |x.|',
      'IF a.\nELSE.|',
      'SELECT SINGLE a FROM t INTO @x.|',
      'CLASS c DEFINITION DEFERRED.|',
      'DATA: BEGIN OF s,|',
      '" IF x.|',
      '* IF x.|',
      // A branch ends with its block: CATCH in a TRY is no CATCH SYSTEM-EXCEPTIONS.
      'METHOD m.\n  TRY.\n      x = 1.\n    CATCH cx_a INTO DATA(e).|\n  ENDTRY.\nENDMETHOD.',
      'TRY.\n  CATCH BEFORE UNWIND cx.|\nENDTRY.',
      'TRY.\n  CATCH cx_a.|\n  CATCH cx_b.\nENDTRY.',
      'TRY.\n  x = 1.\n  CATCH cx_a.|',
      'CASE a.\n  WHEN 1.|',
      // The closer is missing behind the last branch or section: here it would cut that off.
      'IF a.|\n  x = 1.\nELSE.\n  x = 2.',
      'IF a.|\nELSEIF b.\n  x = 2.',
      'METHOD m.\n  TRY.|\n    CATCH cx.\nENDMETHOD.',
      'CASE a.|\n  WHEN 1.\n    x = 1.\n  * old\n',
      'CLASS c DEFINITION.|\n  PUBLIC SECTION.\n    METHODS m.',
    ];
    for (const doc of docs) assert.equal(press('Enter', doc), null, doc);
    const disabled = stateOf('IF x.', { closeBlocks: false });
    assert.equal(
      disabled
        .facet(keymap)
        .flat()
        .some((binding) => binding.key === 'Enter'),
      false,
    );
  });

  it('adds no closer while the closer may lie past what the editor has parsed', (t) => {
    const doc = `IF 1 = 1.\n${'  WRITE x.\n'.repeat(10_000)}`;
    // A new state has parsed only the start of the document.
    const state = EditorState.create({ doc, extensions: abap() });
    assert.ok(syntaxTree(state).length < doc.length);
    const view = {
      state: state.update({ selection: { anchor: 'IF 1 = 1.'.length } }).state,
      dispatch(tr: Transaction) {
        this.state = tr.state;
      },
    };
    const enter = view.state
      .facet(keymap)
      .flat()
      .find((b) => b.key === 'Enter');
    // Exhaust COMMAND_PARSE_BUDGET on the first step so ensureSyntaxTree cannot reach the end.
    let now = 0;
    t.mock.method(Date, 'now', () => (now += 100));
    const handled = enter?.run?.(view as unknown as EditorView);
    t.mock.restoreAll();
    assert.equal(handled, false);
    assert.equal(view.state.doc.toString(), doc);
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
      '  CATCH',
      '    cx.',
      '  CLEANUP.',
      'ENDTRY',
    ].join('\n');
    assert.equal(reindent(doc), doc);
    assert.equal(reindent('TRY.\n  x = 1.\n  ENDTRY .'), 'TRY.\n    x = 1.\nENDTRY .');
  });

  it('writes keywords in the case typed, or in the configured case', () => {
    for (const [doc, config, word, other] of [
      ['x = 1.\n', undefined, 'LOOP', 'loop'],
      ['LO', undefined, 'LOOP', 'loop'],
      ['lo', undefined, 'loop', 'LOOP'],
      ['Lo', undefined, 'loop', 'LOOP'],
      ['lo', { keywordCase: 'upper' }, 'LOOP', 'loop'],
      ['LO', { keywordCase: 'lower' }, 'loop', 'LOOP'],
      ['LO', { keywordCase: 'auto' }, 'LOOP', 'loop'],
    ] as const) {
      const labels = keywordsOffered(doc, config);
      assert.ok(labels.has(word), `${doc} ${word}`);
      assert.ok(!labels.has(other), `${doc} ${other}`);
    }
    // Snippets follow the keyword case, and still parse.
    const lower = completeAt(stateOf('lo'), 2, true)?.options;
    const snippet = lower?.find((o) => o.label === 'loop' && o.apply);
    assert.ok(snippet);
    const code = expand(snippet);
    assert.ok(code.startsWith('loop at '), code);
    assert.ok(!parser.parse(code).toString().includes('\u26a0'), code);
  });

  it('ranks statement keywords first at a statement start, the fitting additions inside one', () => {
    /** The boost of the keyword `label` offered at the end of `doc` (explicitly). */
    const boost = (doc: string, label: string) =>
      completeAt(stateOf(doc), doc.length, true)?.options.find(
        (o) => o.label === label && o.type === 'keyword' && !o.apply,
      )?.boost;
    for (const doc of [
      '',
      'x = 1.\nLO',
      'x = 1.\n',
      'IF a = 1.\n  LO',
      'METHOD m.\n  " note\n  LO',
    ]) {
      // Common statements before rare ones, additions not at all.
      assert.equal(boost(doc, 'LOOP'), 3, doc);
      assert.equal(boost(doc, 'LOAD'), 2, doc);
      assert.equal(boost(doc, 'INTO'), undefined, doc);
    }
    assert.equal(boost('x = 1.\nlo', 'loop'), 3);
    assert.equal(boost('x = 1.\nCLASS-D', 'CLASS-DATA'), 3);
    assert.equal(boost('x = 1.\nCLASS-E', 'CLASS-EVENTS'), 2);
    assert.equal(boost('STAT', 'STATICS'), 2);
    assert.equal(boost('STAT', 'STATIC'), undefined);
    for (const [doc, fits] of [
      ['LOOP AT lt IN', 'INTO'],
      ['LOOP AT lt ASSIGNING <fs> WH', 'WHERE'],
      ['READ TABLE lt WITH KEY id = 1 INTO ls TR', 'TRANSPORTING'],
      ['DATA lv TY', 'TYPE'],
      ['CREATE OBJECT obj FOR TE', 'TESTING'],
      ['MODIFY itab FROM row ASSIGNING <fs> ELSE UN', 'UNASSIGN'],
      ['DATA: a TYPE i,\n      b TY', 'TYPE'],
      ['IF a IS IN', 'INITIAL'],
      ['METHODS m IM', 'IMPORTING'],
      ['SELECT * FROM t WH', 'WHERE'],
    ] as const) {
      assert.equal(boost(doc, fits), 2, doc);
      assert.equal(boost(doc, 'LOOP'), undefined, doc);
    }
    // An assignment ranks no keyword first; names keep their boost.
    assert.equal(boost('x = a IN', 'INTO'), undefined);
    assert.equal(
      completeAt(stateOf('DATA lv TYPE i.\nl'), 17, true)?.options.find((o) => o.label === 'lv')
        ?.boost,
      1,
    );
  });

  it('ranks only keywords that completion offers', () => {
    const offered = new Set(
      complete('X', true)
        ?.options.filter((o) => o.type === 'keyword')
        .map((o) => o.label),
    );
    assert.ok(ADDITIONS.size > 0 && COMMON_STATEMENTS.size > 0);
    for (const [statement, additions] of ADDITIONS) {
      assert.ok(additions.size > 0, statement);
      for (const word of additions) assert.ok(offered.has(word), `${statement}: ${word}`);
    }
    for (const word of COMMON_STATEMENTS) assert.ok(offered.has(word), word);
  });

  it('keeps FORMAT in the body of an event, unlike FORM', () => {
    const doc = 'START-OF-SELECTION.\n  FORMAT RESET.\nFORM f.\nENDFORM.';
    assert.equal(reindent(doc), doc);
  });

  it('dedents top-level blocks and dynpro or GET events after an EventBlock', () => {
    const cases = [
      'PROCESS BEFORE OUTPUT.',
      'PROCESS AFTER INPUT.',
      'PROCESS ON HELP-REQUEST.',
      'PROCESS ON VALUE-REQUEST.',
      'GET spfli.',
      'INTERFACE lif.',
      'FUNCTION z_fn.',
      'FORM f.',
      'CLASS lcl DEFINITION.',
      'MODULE m OUTPUT.',
    ];
    for (const next of cases) {
      const doc = `START-OF-SELECTION.\n  WRITE 1.\n${next}`;
      const state = stateOf(doc);
      assert.equal(getIndentation(state, doc.indexOf(next)), 0, next);
    }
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
      'abapCompletionPath',
      'abapHover',
      'abapLanguage',
      'abapOccurrences',
      'abapOutline',
      'abapSchemaCompletionSource',
      'abapSnippets',
      'goToAbapDeclaration',
      'prettyPrint',
    ]);
    assert.equal(entry.abapLanguage, abapLanguage);
    assert.equal(entry.abap().language, abapLanguage);
  });
});

it('indents a nested opener beyond the initial parse on Enter', (t) => {
  t.mock.method(Date, 'now', () => 0);
  const doc = `${'WRITE x.\n'.repeat(400)}IF outer.\n  IF inner.`;
  const state = EditorState.create({ doc, selection: { anchor: doc.length }, extensions: abap() });
  assert.ok(syntaxTree(state).length < doc.length);
  const edit = runKey(state, 'Enter');
  assert.equal(edit?.state.sliceDoc(doc.length), '\n    \n  ENDIF.');
});

it('shows indentation services the new line as Enter leaves it', () => {
  const lines: [number | null, string][] = [];
  const service = indentService.of((cx, pos) => {
    lines.push([cx.simulatedBreak, cx.textAfterPos(pos)]);
    return 3;
  });
  const state = parsed('IF a.  ', [service, abap()]).update({ selection: { anchor: 5 } }).state;
  assert.equal(runKey(state, 'Enter')?.newDoc.toString(), 'IF a.\n   \nENDIF.');
  assert.deepEqual(lines, [[5, '']]);
});

it('waits for no parse on Enter where no block can open', (t) => {
  // A clock that stands still lets every parse that starts end.
  t.mock.method(Date, 'now', () => 0);
  const rest = 'WRITE x.\n'.repeat(5_000);
  assert.ok(parsesOnEnter(`IF a.|\n${rest}`));
  for (const line of ['WRITE a.|', 'IF a.| b', 'IF a|', 'CASE a.\n  WHEN 1.|'])
    assert.ok(!parsesOnEnter(`${line}\n${rest}`), line);
  // Without a period before the cursor, not even the text up to it.
  assert.ok(!parsesOnEnter(`${rest}IF a|`));
});

it('adds a closer when only the parse up to the cursor runs out of time', (t) => {
  const doc = `${'WRITE x.\n'.repeat(400)}IF a.`;
  const state = EditorState.create({ doc, selection: { anchor: doc.length }, extensions: abap() });
  assert.ok(syntaxTree(state).length < doc.length);
  // The clock passes the first time limit at once, then stands still.
  let looks = 0;
  t.mock.method(Date, 'now', () => (looks++ === 0 ? 0 : 1000));
  assert.equal(runKey(state, 'Enter')?.state.sliceDoc(doc.length), '\n  \nENDIF.');
});

it('indents a macro SELECT with a comment and recognizes report events', () => {
  for (const [header, body] of [
    ['AT SELECTION-SCREEN.', '    WRITE 1.'],
    ['AT LAST.', '    WRITE 1.\n  ENDAT.'],
    ['SELECT SINGLE id " a comment.\n  FROM t INTO result.', '  WRITE result.'],
    ['SELECT * FROM mara INTO wa. " loop', '    WRITE wa.\n  ENDSELECT.'],
  ] as const) {
    const doc = `DEFINE m.\n  ${header}\n${body}\nEND-OF-DEFINITION.`;
    assert.equal(reindent(doc.replaceAll(/^ +/gmu, '')), doc);
  }
});

it('keeps multiline SELECT loops inside their enclosing macro block', () => {
  const doc = [
    'DEFINE m.',
    '  IF a = 1.',
    '    SELECT * FROM a',
    '    INTO b.',
    '      WRITE 1.',
    '    ENDSELECT.',
    '    WRITE 2.',
    '  ENDIF.',
    'END-OF-DEFINITION.',
  ].join('\n');
  assert.equal(reindent(doc.replaceAll(/^ +/gmu, '')), doc);
});

it('does not open a macro control break for assignments or a completed AT block', () => {
  for (const line of ['at = 2.', 'AT LAST. WRITE 1. ENDAT.']) {
    const doc = `DEFINE m.\n  ${line}\n  WRITE 2.\nEND-OF-DEFINITION.`;
    assert.equal(reindent(doc.replaceAll(/^ +/gmu, '')), doc);
  }
});

it('indents macro statements by complete headers and matching closers', () => {
  for (const body of [
    ['  if = 2.', '  WRITE 2.'],
    ['  IF &1 = 1. WRITE &1. ENDIF.', '  WRITE 2.'],
    ['  WRITE 1. IF &1 = 1.', '    WRITE 2.', '  ENDIF.'],
    ['  IF &1 = 1. IF &2 = 2.', '    WRITE 2.', '  ENDIF. ENDIF.', '  WRITE 3.'],
    // The blocks these belong to are open where the macro is used.
    ['  ELSE.', '  WRITE 1.', '  ENDIF.', '  ENDLOOP.', '  WRITE 2.'],
    // A parameter in place of a name.
    ['  CLASS &1 DEFINITION.', '    PUBLIC SECTION.', '      METHODS &2.', '  ENDCLASS.'],
  ]) {
    const doc = ['DEFINE m.', ...body, 'END-OF-DEFINITION.'].join('\n');
    assert.equal(reindent(doc.replaceAll(/^ +/gmu, '')), doc);
  }
});

it('indents each macro of a document by its own body, with the indentation unit in use', () => {
  const doc = [
    'METHOD m.',
    '\tDEFINE a.',
    '\t\tIF &1 = 1.',
    '\t\t\tx = f(',
    '\t\t\t\ty = 1',
    '\t\t\t).',
    '\t\tENDIF.',
    '\tEND-OF-DEFINITION.',
    '\tDEFINE b.',
    '\t\tx = 1.',
    '\t\ty = 2.',
    '\t\tz = 3.',
    '\tEND-OF-DEFINITION.',
    'ENDMETHOD.',
  ].join('\n');
  const tabs = [abap(), indentUnit.of('\t'), EditorState.tabSize.of(8)];
  const state = parsed(doc.replaceAll(/^\t+/gmu, ''), tabs);
  const changes = indentRange(state, 0, state.doc.length);
  assert.equal(
    state.update({ changes }).state.doc.toString(),
    doc.replace('\t\t\t\ty = 1\n\t\t\t)', '\t\t\ty = 1\n\t\t\t)'),
  );
});

it('indents a macro however long its body takes to parse', (t) => {
  const state = stateOf('DEFINE m.\nIF &1 = 1.\nx = 1.\nENDIF.\nEND-OF-DEFINITION.');
  // The first parse of a new state stops once 20 ms have passed.
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 1000));
  const changes = indentRange(state, 0, state.doc.length);
  assert.equal(
    state.update({ changes }).state.doc.toString(),
    'DEFINE m.\n  IF &1 = 1.\n    x = 1.\n  ENDIF.\nEND-OF-DEFINITION.',
  );
});

it('opens new lines in a macro as in other code', () => {
  const cases: [string, number][] = [
    ['DEFINE m.|', 2],
    ['DEFINE m.\n|', 2],
    ['DEFINE m.\n  &1 = 2|\nEND-OF-DEFINITION.', 4],
    ['DEFINE m.\n  x = f( a = &1|\nEND-OF-DEFINITION.', 9],
    // What follows the cursor moves to the new line.
    ['x = 1.\n  DEFINE m.\n    CALL FUNCTION f\n      EXPORTING| a = 1.\n  END-OF-DEFINITION.', 8],
    ['DEFINE m.\n  IF a = 1. |ENDIF.\nEND-OF-DEFINITION.', 2],
    ['DEFINE m.\n  x = f(|).\nEND-OF-DEFINITION.', 2],
    // What shares the line of DEFINE keeps its column.
    ['DEFINE m. x = f( a,|\nb ).\nEND-OF-DEFINITION.', 17],
    ['METHOD m.\n\tx = 1. DEFINE m. x = f( a,|\nb ).\nEND-OF-DEFINITION.', 28],
  ];
  for (const [doc, expected] of cases) assert.equal(enterIndent(doc), expected, doc);
});

it('opens a line of its own between brackets in a macro', () => {
  const doc = 'DEFINE m.\n  x = f(|).\nEND-OF-DEFINITION.';
  const cursor = { anchor: doc.indexOf('|') };
  const { state } = stateOf(doc.replace('|', '')).update({ selection: cursor });
  const edits: Transaction[] = [];
  insertNewlineAndIndent({ state, dispatch: (tr) => edits.push(tr) });
  assert.equal(edits[0]?.newDoc.toString(), 'DEFINE m.\n  x = f(\n    \n  ).\nEND-OF-DEFINITION.');
});

it('comments a shared cursor line once and ignores whitespace-only lines', () => {
  const doc = 'WRITE x.\n   \nWRITE y.';
  const state = parsed(doc, [abap(), EditorState.allowMultipleSelections.of(true)]).update({
    selection: EditorSelection.create([
      EditorSelection.cursor(1),
      EditorSelection.range(4, doc.length),
    ]),
  }).state;
  assert.equal(state.selection.ranges.length, 2);
  assert.equal(runKey(state, 'Mod-/')?.newDoc.toString(), '*WRITE x.\n   \n*WRITE y.');
});

it('reports only committed edits when toggling across a SQL closer', (t) => {
  // The second press reads the text without the comments, for at most 50 ms.
  t.mock.method(Date, 'now', () => 0);
  const doc = 'EXEC SQL.\nSELECT 1 FROM t\nENDEXEC.';
  const edits: string[] = [];
  const observer = EditorState.transactionFilter.of((tr) => {
    if (tr.docChanged) edits.push(tr.newDoc.toString());
    return tr;
  });
  const state = parsed(doc, [abap(), observer]).update({
    selection: EditorSelection.single(doc.indexOf('SELECT'), doc.length),
  }).state;
  const comment = runKey(state, 'Mod-/');
  assert.ok(comment);
  assert.equal(comment.annotation(Transaction.userEvent), 'input.comment');
  const uncomment = runKey(comment.state, 'Mod-/');
  assert.equal(uncomment?.annotation(Transaction.userEvent), 'delete.uncomment');
  assert.deepEqual(edits, ['EXEC SQL.\n-- SELECT 1 FROM t\n*ENDEXEC.', doc]);
});

describe('comments when a parse runs out of time', () => {
  it('stay as they are while the language of a line is unknown', (t) => {
    const lines = 'WRITE x.\n'.repeat(400);
    for (const selected of ['" note\nWRITE y.', 'WRITE y.\n* note', '" note\n" more']) {
      const state = EditorState.create({ doc: lines + selected, extensions: abap() });
      assert.ok(syntaxTree(state).length < state.doc.length);
      assert.deepEqual(commentUnparsed(t, state, selected), { handled: true, text: [] }, selected);
    }
  });

  it('stay in an embedded block, whose closer needs the document parsed without its star', (t) => {
    const state = stateOf('EXEC SQL.\nSELECT 1 FROM t\n*ENDEXEC.');
    assert.deepEqual(commentUnparsed(t, state, '*ENDEXEC.'), { handled: true, text: [] });
  });

  it('go from ABAP lines, which need no second parse', (t) => {
    const state = stateOf('*IF a.\n*ENDIF.');
    assert.deepEqual(commentUnparsed(t, state, '*IF'), { handled: true, text: ['IF a.\nENDIF.'] });
  });
});

it('suppresses explicit completion only inside the inline name', () => {
  const doc = 'DATA(amount) = 1.';
  const state = stateOf(doc);
  const open = doc.indexOf('(');
  const close = doc.indexOf(')');
  for (const pos of [open + 1, open + 3, close]) assert.ok(completeAt(state, pos, true) === null);
  for (const pos of [open, close + 1])
    assert.ok(completeAt(state, pos, true)?.options.some((o) => o.label === 'WRITE'));
});

it('replaces only the typed component', () => {
  const doc = 'DATA: BEGIN OF row, amount TYPE i, END OF row.\nWRITE row-amo';
  const result = complete(doc, true);
  assert.ok(result && result.options.some((o) => o.label === 'amount'));
  assert.equal(result.from, doc.indexOf('row-') + 4);
});

it('keeps keywords in static methods', () => {
  const method = complete(
    'CLASS lcl DEFINITION. PUBLIC SECTION. CLASS-METHODS run. ENDCLASS. CLASS lcl IMPLEMENTATION. METHOD run. WRITE ',
    true,
  );
  assert.ok(method && method.options.some((o) => o.label === 'WRITE'));
  assert.ok(!method.options.some((o) => ['ME', 'SUPER'].includes(o.label.toUpperCase())));
});
