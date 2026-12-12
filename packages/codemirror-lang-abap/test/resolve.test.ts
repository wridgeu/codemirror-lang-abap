import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';

import { abapCompletion } from '../src/complete.ts';
import { declarationHover } from '../src/hover.ts';
import { abap } from '../src/index.ts';
import { declarationOf, nameAt, occurrences } from '../src/resolve.ts';

/** A state of `text` with its finished parse tree (an update moves it into the state). */
function parsed(text: string): EditorState {
  const created = EditorState.create({ doc: text, extensions: abap() });
  ensureSyntaxTree(created, text.length, 5000);
  return created.update({}).state;
}

/** The state of `source` without its cursor mark `§`, and where the mark was. */
function at(source: string): { state: EditorState; pos: number } {
  const pos = source.indexOf('§');
  assert.ok(pos >= 0, 'a cursor mark');
  return { state: parsed(source.replace('§', '')), pos };
}

/** What completion offers at the mark. */
function complete(source: string): CompletionResult | null {
  const { state, pos } = at(source);
  return abapCompletion(new CompletionContext(state, pos, true));
}

/** The labels completion offers at the mark. */
const labels = (source: string) => complete(source)?.options.map((o) => o.label) ?? null;

/** The labels of the declared names completion offers at the mark (not keywords or types). */
const names = (source: string) =>
  complete(source)
    ?.options.filter((o) => o.boost === 1)
    .map((o) => o.label) ?? [];

/** The occurrences of the name at the mark, as `line:column` (lines from 1). */
function marks(source: string): string[] {
  const { state, pos } = at(source);
  const node = nameAt(state, pos);
  assert.ok(node, 'a name at the mark');
  return occurrences(state, node).map((n) => {
    const line = state.doc.lineAt(n.from);
    return `${line.number}:${n.from - line.from}`;
  });
}

/** The declaration of the name at the mark, as `line: text from the name on`. */
function declared(source: string): string | null {
  const { state, pos } = at(source);
  const node = nameAt(state, pos);
  const declaration = node && declarationOf(state, node);
  if (!declaration) return null;
  const line = state.doc.lineAt(declaration.from);
  return `${line.number}: ${state.sliceDoc(declaration.from, line.to)}`;
}

/** `text` with the cursor mark after the `nth` (from 0) `word` in it. */
function mark(text: string, word: string, nth = 0): string {
  let from = -1;
  for (let i = 0; i <= nth; i++) from = text.indexOf(word, from + 1);
  assert.ok(from >= 0, `${word} ${nth}`);
  return `${text.slice(0, from + word.length)}§${text.slice(from + word.length)}`;
}

/** `template` with `use` in place of `place` (`@@`), and its other places (`@x@`) left empty. */
const put = (template: string, use: string, place = '@@') =>
  template.replace(place, use).replaceAll(/@\w*@/gu, '');

describe('method parameters', () => {
  const methods = [
    'DATA val TYPE i.',
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS a IMPORTING val TYPE string.',
    '    METHODS b IMPORTING val TYPE i.',
    'ENDCLASS.',
    'CLASS lcl IMPLEMENTATION.',
    '  METHOD a.',
    '    WRITE val.',
    '  ENDMETHOD.',
    '  METHOD b.',
    '    WRITE val.',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'START-OF-SELECTION.',
    '  val = 1.',
  ].join('\n');

  it('are names of their method only, from a use and from the declaration', () => {
    assert.deepEqual(marks(mark(methods, 'val', 3)), ['4:24', '9:10']);
    assert.deepEqual(marks(mark(methods, 'val', 1)), ['4:24', '9:10']);
    assert.equal(declared(mark(methods, 'val', 3)), '4: val TYPE string.');
  });

  it('do not take a global name of the same spelling', () => {
    assert.deepEqual(marks(mark(methods, 'val', 5)), ['1:5', '16:2']);
  });

  it('are those of the redefined method in a redefinition', () => {
    const source = [
      'CLASS lsup DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS pm IMPORTING px TYPE i.',
      'ENDCLASS.',
      'CLASS lsub DEFINITION INHERITING FROM lsup.',
      '  PUBLIC SECTION.',
      '    METHODS pm REDEFINITION.',
      'ENDCLASS.',
      'CLASS lsup IMPLEMENTATION.',
      '  METHOD pm.',
      '    WRITE px.',
      '  ENDMETHOD.',
      'ENDCLASS.',
      'CLASS lsub IMPLEMENTATION.',
      '  METHOD pm.',
      '    WRITE px§.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.deepEqual(marks(source), ['3:25', '11:10', '16:10']);
  });

  it('are named in calls: `m( p = 1 )`, `NEW c( p = 1 )`, and components in `VALUE t( c = 1 )`', () => {
    const source = [
      'TYPES: BEGIN OF ty, comp TYPE i, END OF ty.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS constructor IMPORTING iv_c TYPE i.',
      '    METHODS run IMPORTING iv_n TYPE i.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  DATA(lo) = NEW lcl( iv_c = 1 ).',
      '  lo->run( iv_n = 2 ).',
      '  lo->run( EXPORTING iv_n = 3 ).',
      '  DATA(ls) = VALUE ty( comp = 4 ).',
    ].join('\n');
    assert.deepEqual(marks(mark(source, 'iv_n')), ['5:26', '9:11', '10:21']);
    assert.equal(declared(mark(source, 'iv_c', 1)), '4: iv_c TYPE i.');
    assert.equal(declared(mark(source, 'comp', 1)), '1: comp TYPE i, END OF ty.');
  });
});

describe('names after a selector', () => {
  it('are looked up in what the chain before them gives', () => {
    const source = [
      'DATA count TYPE i.',
      'DATA: BEGIN OF ls, count TYPE i, END OF ls.',
      'CLASS c1 DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA mv TYPE i.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS c2 DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS c1 IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA mv TYPE string.',
      '    DATA o2 TYPE REF TO c2.',
      '    @@',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(put(source, 'me->mv§ = 1.')), '5: mv TYPE i.');
    assert.equal(declared(put(source, 'mv§ = `a`.')), '14: mv TYPE string.');
    assert.equal(declared(put(source, 'o2->run§( ).')), '10: run.');
    assert.equal(declared(put(source, 'ls-count§ = 1.')), '2: count TYPE i, END OF ls.');
    assert.equal(declared(put(source, 'count§ = ls-count.')), '1: count TYPE i.');
  });

  it('occur only where the chain before them resolves alike', () => {
    const source = [
      'DATA count TYPE i.',
      'DATA: BEGIN OF ls, count TYPE i, END OF ls.',
      'DATA ls2 LIKE ls.',
      'count = ls-count + ls2-count.',
    ].join('\n');
    assert.deepEqual(marks(mark(source, 'count', 3)), ['2:19', '4:11', '4:23']);
    assert.deepEqual(marks(mark(source, 'count', 2)), ['1:5', '4:0']);
  });

  it('are those of the class when a global name is spelled alike', () => {
    const source = [
      'DATA mv TYPE i.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA mv TYPE string.',
      '    METHODS a.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD a.',
      "    mv§ = 'x'.",
      '  ENDMETHOD.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  mv = 1.',
    ].join('\n');
    assert.equal(declared(source), '4: mv TYPE string.');
    assert.deepEqual(marks(source), ['4:9', '9:4']);
  });
});

describe('component completion', () => {
  it('offers the components after a structure named like a keyword before a dash', () => {
    for (const name of ['top', 'char', 'abap']) {
      const source = `DATA: BEGIN OF ${name}, comp TYPE i, END OF ${name}.\nSTART-OF-SELECTION.\n  ${name}-§`;
      assert.deepEqual(labels(source), ['comp'], name);
      const typed = complete(source.replace(`${name}-§`, `${name}§`));
      const validFor = typed?.validFor as (text: string) => boolean;
      assert.equal(validFor(`${name}-`), false, `${name}: asks again after the dash`);
    }
  });

  it('follows types named through a class or interface', () => {
    const source = [
      'INTERFACE lif.',
      '  TYPES: BEGIN OF ty_s, a TYPE i, b TYPE i, END OF ty_s.',
      '  TYPES tt_s TYPE STANDARD TABLE OF ty_s WITH EMPTY KEY.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif.',
      '    TYPES: BEGIN OF ty_c, c1 TYPE i, END OF ty_c.',
      '    DATA ms TYPE ty_c.',
      '    DATA mt TYPE lif~tt_s.',
      '    METHODS m.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD m.',
      '@m@',
      '  ENDMETHOD.',
      'ENDCLASS.',
      'DATA lo TYPE REF TO lcl.',
      'START-OF-SELECTION.',
      '@@',
    ].join('\n');
    assert.deepEqual(labels(put(source, 'DATA ls TYPE lcl=>ty_c.\nls-§')), ['c1']);
    assert.deepEqual(labels(put(source, 'DATA ls TYPE lif=>ty_s.\nls-§')), ['a', 'b']);
    assert.deepEqual(labels(put(source, 'lo->ms-§')), ['c1']);
    assert.deepEqual(labels(put(source, 'DATA ls TYPE lif~ty_s.\nls-§', '@m@')), ['a', 'b']);
    assert.deepEqual(labels(put(source, 'LOOP AT mt INTO DATA(l).\nl-§', '@m@')), ['a', 'b']);
  });

  it('takes INCLUDE TYPE and INCLUDE STRUCTURE over, with AS and a suffix', () => {
    const source = [
      'TYPES: BEGIN OF ty_a, a1 TYPE i, a2 TYPE i, END OF ty_a.',
      'DATA gs_a TYPE ty_a.',
      'TYPES: BEGIN OF ty_b.',
      '  INCLUDE TYPE ty_a AS grp RENAMING WITH SUFFIX _x.',
      'TYPES: b1 TYPE i.',
      '  INCLUDE STRUCTURE gs_a.',
      'TYPES END OF ty_b.',
      'DATA gs TYPE ty_b.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.deepEqual(labels(put(source, 'gs-§')), ['a1_x', 'a2_x', 'grp', 'b1', 'a1', 'a2']);
    assert.deepEqual(labels(put(source, 'gs-grp-§')), ['a1', 'a2']);
    assert.equal(declared(put(source, 'gs-a2_x§ = 1.')), '1: a2 TYPE i, END OF ty_a.');
  });

  it('reads data references, inline declarations from calls and data, and range tables', () => {
    const source = [
      'TYPES: BEGIN OF ty, a TYPE i, END OF ty.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    CLASS-METHODS create RETURNING VALUE(r) TYPE REF TO lcl.',
      '    DATA attr TYPE i.',
      'ENDCLASS.',
      'DATA lr TYPE REF TO ty.',
      'DATA gs TYPE ty.',
      'DATA gv TYPE i.',
      'SELECT-OPTIONS s_v FOR gv.',
      'RANGES r_v FOR gv.',
      'DATA lt_r TYPE RANGE OF i.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.deepEqual(labels(put(source, 'lr->§')), ['a']);
    assert.deepEqual(labels(put(source, 'lr->*-§')), ['a']);
    const created = put(source, 'DATA(lo) = lcl=>create( ).\n  lo->§');
    assert.deepEqual(labels(created), ['create', 'attr']);
    assert.deepEqual(labels(put(source, 'DATA(v) = gs.\n  v-§')), ['a']);
    const range = ['sign', 'option', 'low', 'high'];
    assert.deepEqual(labels(put(source, 's_v-§')), range);
    assert.deepEqual(labels(put(source, 'r_v-§')), range);
    assert.deepEqual(labels(put(source, 'LOOP AT lt_r INTO DATA(l).\n  l-§')), range);
  });
});

describe('declarations', () => {
  it('reads event handler parameters, which have no type', () => {
    const source = [
      'DATA sender TYPE i.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS on_click FOR EVENT added_function OF cl_salv_events',
      '      IMPORTING e_salv_function sender.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD on_click.',
      '    @@',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const offered = names(put(source, '§'));
    assert.ok(offered.includes('e_salv_function') && offered.includes('sender'), offered.join());
    const use = put(source, 'WRITE e_salv_function§.');
    assert.equal(declared(use), '5: e_salv_function sender.');
    assert.deepEqual(marks(put(source, 'WRITE sender§.')), ['5:32', '9:10']);
  });

  it('reads enumerations, with and without a structure', () => {
    const source = [
      'TYPES: BEGIN OF ENUM ty_e, red, green,',
      '       END OF ENUM ty_e.',
      'TYPES: BEGIN OF ENUM ty_f STRUCTURE c_f, on, off, END OF ENUM ty_f STRUCTURE c_f.',
      'START-OF-SELECTION.',
      '  §',
    ].join('\n');
    const offered = complete(source)?.options.filter((o) => o.boost === 1);
    const shown = offered?.map((o) => `${o.label}:${o.type}`);
    assert.deepEqual(shown, [
      'ty_e:type',
      'red:constant',
      'green:constant',
      'ty_f:type',
      'c_f:constant',
    ]);
    assert.deepEqual(labels(source.replace('§', 'c_f-§')), ['on', 'off']);
    assert.equal(declared(source.replace('§', 'DATA(x) = green§.')), '1: green,');
  });

  it('finds a class at its definition, not its forward declaration', () => {
    const source = [
      'CLASS lcl DEFINITION DEFERRED.',
      'DATA lo TYPE REF TO lcl.',
      'CLASS lcl DEFINITION.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  lo = NEW lcl§( ).',
    ].join('\n');
    assert.equal(declared(source), '3: lcl DEFINITION.');
    assert.deepEqual(marks(source), ['1:6', '2:20', '3:6', '6:11']);
  });

  it('offers macros, and a name once whatever its case', () => {
    const source =
      'DATA lv_a TYPE i.\nDATA LV_A2 TYPE i.\nDEFINE mac.\nEND-OF-DEFINITION.\nFORM f.\n  DATA LV_A TYPE i.\n  §\nENDFORM.';
    const offered = names(source);
    assert.ok(offered.includes('mac'), offered.join());
    assert.equal(
      offered.filter((label) => label.toLowerCase() === 'lv_a').length,
      1,
      offered.join(),
    );
  });

  it('shows the declaration of a component on hover', () => {
    const { state, pos } = at('DATA: BEGIN OF ls, count TYPE i, END OF ls.\nls-co§unt = 1.');
    assert.equal(declarationHover(state, pos)?.text, 'DATA: BEGIN OF ls, count TYPE i, END OF ls.');
  });
});

describe('member visibility', () => {
  const classes = [
    'CLASS lcl DEFINITION FRIENDS lfriend.',
    '  PUBLIC SECTION.',
    '    METHODS pub.',
    '  PROTECTED SECTION.',
    '    DATA prot TYPE i.',
    '  PRIVATE SECTION.',
    '    DATA priv TYPE i.',
    'ENDCLASS.',
    'CLASS lsub DEFINITION INHERITING FROM lcl.',
    '  PUBLIC SECTION.',
    '    METHODS m.',
    'ENDCLASS.',
    'CLASS lfriend DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS m.',
    'ENDCLASS.',
    'CLASS lsub IMPLEMENTATION.',
    '  METHOD m.',
    '@s@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'CLASS lfriend IMPLEMENTATION.',
    '  METHOD m.',
    '@f@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'DATA lo TYPE REF TO lcl.',
    'START-OF-SELECTION.',
    '  lo->',
  ].join('\n');

  it('offers public members outside, protected ones in subclasses, all to friends', () => {
    const outside = put(classes, '', '@s@');
    const { state } = at(`${outside}§`);
    const result = abapCompletion(new CompletionContext(state, state.doc.length, true));
    assert.deepEqual(
      result?.options.map((o) => o.label),
      ['pub'],
    );
    assert.deepEqual(labels(put(classes, 'me->§', '@s@')), ['m', 'pub', 'prot']);
    const friend = put(classes, 'DATA o TYPE REF TO lcl.\n o->§', '@f@');
    assert.deepEqual(labels(friend), ['pub', 'prot', 'priv']);
  });
});
