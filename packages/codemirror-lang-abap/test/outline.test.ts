import assert from 'node:assert/strict';
import { it } from 'node:test';

import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';

import { abap, abapOutline, type AbapOutlineEntry } from '../src/index.ts';

const doc = [
  'REPORT zdemo.',
  'INTERFACE lif. METHODS run. ENDINTERFACE.',
  'CLASS lcl DEFINITION.',
  '  PUBLIC SECTION.',
  '    INTERFACES lif.',
  'ENDCLASS.',
  'CLASS lcl IMPLEMENTATION.',
  '  METHOD lif~run.',
  '    IF 1 = 1. ENDIF.',
  '  ENDMETHOD.',
  '  method helper.',
  '  ENDMETHOD.',
  'ENDCLASS.',
  'FORM do_it USING p.',
  'ENDFORM.',
  'FUNCTION z_func.',
  'ENDFUNCTION.',
  'MODULE status_0100 OUTPUT.',
  'ENDMODULE.',
  'AT SELECTION-SCREEN  OUTPUT.',
  '  WRITE 1.',
  'START-OF-SELECTION.',
  '  PERFORM do_it USING 1.',
].join('\n');

/**
 * A state on `text`, its document parsed. The outline parses for at most 20 ms, which a busy
 * machine may not give even a small document.
 */
function parsed(text: string): EditorState {
  const state = EditorState.create({ doc: text, extensions: abap() });
  ensureSyntaxTree(state, text.length, 5000);
  return state;
}

/** An entry as `kind name "first words of the block"` with its children indented. */
function show(entries: AbapOutlineEntry[], depth = 0): string[] {
  return entries.flatMap((e) => [
    `${'  '.repeat(depth)}${e.kind} ${e.name} "${doc.slice(e.from, e.to).split('\n').at(-1)}"`,
    ...show(e.children, depth + 1),
  ]);
}

it('lists classes with their methods, procedures and events with their ranges', () => {
  const state = parsed(doc);
  assert.deepEqual(show(abapOutline(state)), [
    'interface lif "INTERFACE lif. METHODS run. ENDINTERFACE."',
    '  method run "run."',
    'class lcl "ENDCLASS."',
    'class lcl "ENDCLASS."',
    '  method lif~run "  ENDMETHOD."',
    '  method helper "  ENDMETHOD."',
    'form do_it "ENDFORM."',
    'function z_func "ENDFUNCTION."',
    'module status_0100 "ENDMODULE."',
    'event AT SELECTION-SCREEN OUTPUT "  WRITE 1."',
    'event START-OF-SELECTION "  PERFORM do_it USING 1."',
  ]);
});

it('starts each entry at its keyword', () => {
  const state = parsed(doc);
  const entries = abapOutline(state).flatMap((e) => [e].concat(e.children));
  assert.equal(entries.length, 11);
  for (const entry of entries) {
    assert.match(
      doc.slice(entry.from),
      /^(?:CLASS|INTERFACE|METHOD|method|FORM|FUNCTION|MODULE|AT|START|run\.)/u,
    );
  }
});

it('lists the methods a class definition declares, chained ones too', () => {
  const text = [
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS run IMPORTING a TYPE i.',
    '    CLASS-METHODS: go, " note',
    '      stop RETURNING VALUE(r) TYPE i.',
    '    DATA methods TYPE i.',
    '  PROTECTED SECTION.',
    '    methods lif~run REDEFINITION.',
    'ENDCLASS.',
  ].join('\n');
  const [definition] = abapOutline(parsed(text));
  assert.deepEqual(
    definition?.children.map((e) => `${e.kind} ${e.name} "${text.slice(e.from, e.to)}"`),
    [
      'method run "run IMPORTING a TYPE i."',
      'method go "go,"',
      'method stop "stop RETURNING VALUE(r) TYPE i."',
      'method lif~run "lif~run REDEFINITION."',
    ],
  );
});

it('lists the methods an interface declares, chained ones too', () => {
  const text = [
    'INTERFACE lif.',
    '  METHODS run IMPORTING a TYPE i.',
    '  CLASS-METHODS: go,',
    '    stop RETURNING VALUE(r) TYPE i.',
    '  DATA mv TYPE i.',
    'ENDINTERFACE.',
  ].join('\n');
  const [iface] = abapOutline(parsed(text));
  assert.deepEqual(
    iface?.children.map((e) => `${e.kind} ${e.name} "${text.slice(e.from, e.to)}"`),
    [
      'method run "run IMPORTING a TYPE i."',
      'method go "go,"',
      'method stop "stop RETURNING VALUE(r) TYPE i."',
    ],
  );
});

it('outlines an empty document as nothing', () => {
  assert.deepEqual(abapOutline(parsed('')), []);
});

it('names an entry past a comment after its keyword', () => {
  const text =
    'FORM " note\n  my_form ##NEEDED.\nENDFORM.\nMETHOD " note\n lif~run.\nENDMETHOD.\nAT SELECTION-SCREEN " internal\n  OUTPUT.\nCLASS c DEFINITION.\n  PUBLIC SECTION.\n    METHODS lif~stop REDEFINITION.\nENDCLASS.';
  const entries = abapOutline(parsed(text));
  assert.deepEqual(
    entries.map((e) => e.name),
    ['my_form', 'lif~run', 'AT SELECTION-SCREEN OUTPUT', 'c'],
  );
  assert.deepEqual(
    entries[3]?.children.map((e) => e.name),
    ['lif~stop'],
  );
});

const manyForms = (i: number) =>
  `FORM f${i}.\n  DATA lv TYPE i.\n  lv = ${i} + lv * 2.\nENDFORM.\n`;

it('outlines a large document from what a short parse gives, then all of it', (t) => {
  const text = Array.from({ length: 40_000 }, (_, i) => manyForms(i)).join('');
  // A clock that ticks 0.01 ms each time the parse reads it: the parse within the outline's budget
  // then takes as many steps on any machine and reaches the same, small part of the document.
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 0.01));
  const state = EditorState.create({ doc: text, extensions: abap() });
  const first = abapOutline(state);
  t.mock.restoreAll();
  assert.ok(first.length > 0 && first.length < 40_000, `${first.length} entries`);
  let outline = first;
  for (let i = 0; i < 1000 && outline.length < 40_000; i++) outline = abapOutline(state);
  assert.equal(outline.length, 40_000);
  // The last entry may be a block the short parse stopped in, which ends later in the whole tree.
  const done = first.length - 1;
  assert.deepEqual(outline.slice(0, done), first.slice(0, done));
  assert.equal(outline[done]?.from, first[done]?.from);
});
