// Cross-feature regression fixtures: each source runs through the public go-to command, the
// occurrence marks and the hover of an editor, and completion, which must all agree on what a
// name refers to. On happy-dom's document (dom.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext } from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { activateHover, EditorView } from '@codemirror/view';

import {
  abap,
  abapCompletion,
  abapHover,
  abapOccurrences,
  goToAbapDeclaration,
} from '../src/index.ts';
import { parent } from './dom.ts';

interface Fixture {
  name: string;
  /** The source, with the cursor marked `§`. */
  source: string;
  /** Where the declaration of the name at the cursor starts, as `line:column`; null for none. */
  declaration: string | null;
  /** Where the occurrences of the name at the cursor start, as `line:column`. */
  occurrences: string[];
  /** Options completion offers at the cursor, as `label:type` (one at least). */
  offers: string[];
  /** Labels it does not offer there. */
  lacks?: string[];
}

const fixtures: Fixture[] = [
  {
    name: 'a global DATA after a class wins over a method of its name',
    source: [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '  ENDMETHOD.',
      'ENDCLASS.',
      'DATA run TYPE i.',
      'START-OF-SELECTION.',
      '  WRITE run§.',
    ].join('\n'),
    declaration: '9:5',
    occurrences: ['9:5', '11:8'],
    offers: ['lcl:class'],
  },
  {
    name: 'a global DATA before a class wins over a method of its name',
    source: [
      'DATA run TYPE i.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  WRITE run§.',
    ].join('\n'),
    declaration: '1:5',
    occurrences: ['1:5', '7:8'],
    offers: ['lcl:class'],
  },
  {
    name: 'a static method does not see an instance method by its name alone',
    source: [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      '    CLASS-METHODS st.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD st.',
      '    WRITE r§',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n'),
    declaration: null,
    occurrences: ['8:10'],
    offers: ['st:method'],
    lacks: ['run'],
  },
  {
    name: 'a bare call names the method, not a variable of its name',
    source: [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA run TYPE i.',
      '    run = 2.',
      '    run§( ).',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n'),
    declaration: '3:12',
    occurrences: ['3:12', '6:9', '9:4'],
    offers: ['lcl:class'],
  },
  {
    name: 'a variable is not the method of its name',
    source: [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA run TYPE i.',
      '    run§ = 2.',
      '    run( ).',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n'),
    declaration: '7:9',
    occurrences: ['7:9', '8:4'],
    offers: ['lcl:class'],
  },
  {
    name: 'a declaration types itself with a farther name of its own',
    source: [
      'DATA foo TYPE i.',
      'FORM run.',
      '  DATA foo LIKE foo§.',
      '  WRITE foo.',
      'ENDFORM.',
    ].join('\n'),
    declaration: '1:5',
    occurrences: ['1:5', '3:16'],
    offers: ['run:function'],
  },
  {
    name: 'a selector does not reach a private attribute from outside',
    source: [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA pub TYPE i.',
      '  PRIVATE SECTION.',
      '    DATA secret TYPE i.',
      'ENDCLASS.',
      'DATA obj TYPE REF TO lcl.',
      'START-OF-SELECTION.',
      '  WRITE obj->secret§.',
    ].join('\n'),
    declaration: null,
    occurrences: ['9:13'],
    offers: ['pub:property'],
    lacks: ['secret'],
  },
  {
    name: 'a REF constructor gives a data reference',
    source: [
      'TYPES: BEGIN OF ty, a TYPE i, END OF ty.',
      'DATA gs TYPE ty.',
      'START-OF-SELECTION.',
      '  DATA(lr) = REF ty( gs ).',
      '  WRITE lr->a§.',
    ].join('\n'),
    declaration: '1:20',
    occurrences: ['1:20', '5:12'],
    offers: ['a:property'],
  },
  ...['CONV lcl=>ty§( 1 )', 'VALUE lcl=>ty§( )', 'REF lcl=>ty§( gv )'].map((operand) => ({
    name: `a qualified constructor type names the class's type: ${operand.split(' ')[0]}`,
    source: [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    TYPES ty TYPE i.',
      'ENDCLASS.',
      'DATA gv TYPE i.',
      'START-OF-SELECTION.',
      `  DATA(x) = ${operand}.`,
    ].join('\n'),
    declaration: '3:10',
    occurrences: ['3:10', `7:${operand.indexOf('ty') + 12}`],
    offers: ['ty:type'],
  })),
  {
    name: "a class attribute's own typing reads the global name: its components",
    source: [
      'DATA: BEGIN OF foo, x TYPE i, END OF foo.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA foo LIKE foo.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    WRITE foo-x§.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n'),
    declaration: '1:20',
    occurrences: ['1:20', '9:14'],
    offers: ['x:property'],
  },
];

/** An editor on `doc` with the cursor at `cursor`, its document parsed. */
function editor(doc: string, cursor: number): EditorView {
  const extensions = [abap(), abapOccurrences(), abapHover()];
  const created = EditorState.create({ doc, selection: { anchor: cursor }, extensions });
  assert.ok(ensureSyntaxTree(created, created.doc.length, 5000));
  return new EditorView({
    state: created.update({}).state,
    parent,
  });
}

/** A position as `line:column`. */
function lineColumn(view: EditorView, pos: number): string {
  const line = view.state.doc.lineAt(pos);
  return `${line.number}:${pos - line.from}`;
}

/** Where go-to puts the selection from the cursor, null when it declines. */
function goTo(view: EditorView): string | null {
  const before = view.state.selection.main.head;
  if (!goToAbapDeclaration(view)) return null;
  const { from } = view.state.selection.main;
  view.dispatch({ selection: { anchor: before } });
  return lineColumn(view, from);
}

/** The text of the hover tooltip at `pos`, null for none. */
function hover(view: EditorView, pos: number): string | null {
  activateHover(view, pos, 1);
  return view.dom.querySelector('.cm-abap-hover')?.textContent ?? null;
}

/** The options completion offers at `pos`, as `label:type`, keywords aside. */
async function offered(view: EditorView, pos: number): Promise<string[]> {
  const result = await abapCompletion(new CompletionContext(view.state, pos, true));
  assert.ok(result, 'expected completion options');
  return result.options.filter((o) => o.type !== 'keyword').map((o) => `${o.label}:${o.type}`);
}

describe('cross-feature fixtures', () => {
  for (const fixture of fixtures) {
    it(fixture.name, async (t) => {
      const pos = fixture.source.indexOf('§');
      const doc = fixture.source.replace('§', '');
      const view = editor(doc, pos);
      t.after(() => view.destroy());
      assert.equal(goTo(view), fixture.declaration, 'go-to');
      const marks = [...view.dom.querySelectorAll('.cm-abap-occurrence')];
      const at = marks.map((el) => lineColumn(view, view.posAtDOM(el)));
      assert.deepEqual(at, fixture.occurrences, 'occurrences');
      const line = fixture.declaration?.split(':')[0];
      const expected = line ? view.state.doc.line(Number(line)).text.trim() : null;
      assert.equal(hover(view, pos - 1), expected, 'hover');
      const options = await offered(view, pos);
      assert.ok(fixture.offers.length, 'a completion expectation');
      for (const option of fixture.offers) assert.ok(options.includes(option), option);
      const labels = new Set(options.map((option) => option.split(':')[0]));
      for (const label of fixture.lacks ?? []) assert.ok(!labels.has(label), label);
    });
  }
});
