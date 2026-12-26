import assert from 'node:assert/strict';
import { it } from 'node:test';

import { EditorState } from '@codemirror/state';
import { CONTEXT_KEYWORDS, KEYWORDS, OPERATOR_WORDS } from 'lezer-abap/words';

import { abap, abapOutline, type AbapOutlineEntry } from '../src/index.ts';
import { parsed } from './parsed.ts';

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

/** An entry as `kind name "first words of the block"` with its children indented. */
function show(entries: AbapOutlineEntry[], depth = 0): string[] {
  return entries.flatMap((e) => [
    `${'  '.repeat(depth)}${e.kind} ${e.name} "${doc.slice(e.from, e.to).split('\n').at(-1)}"`,
    ...show(e.children, depth + 1),
  ]);
}

it('lists classes with their methods, procedures and events with their ranges', () => {
  const state = parsed(doc);
  const outline = abapOutline(state);
  assert.deepEqual(show(outline), [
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
  const starts = outline
    .flatMap((e) => [e].concat(e.children))
    .map((e) => `${e.kind} ${e.name}: ${doc.slice(e.from, doc.indexOf('\n', e.from))}`);
  assert.deepEqual(starts, [
    'interface lif: INTERFACE lif. METHODS run. ENDINTERFACE.',
    'method run: run. ENDINTERFACE.',
    'class lcl: CLASS lcl DEFINITION.',
    'class lcl: CLASS lcl IMPLEMENTATION.',
    'method lif~run: METHOD lif~run.',
    'method helper: method helper.',
    'form do_it: FORM do_it USING p.',
    'function z_func: FUNCTION z_func.',
    'module status_0100: MODULE status_0100 OUTPUT.',
    'event AT SELECTION-SCREEN OUTPUT: AT SELECTION-SCREEN  OUTPUT.',
    'event START-OF-SELECTION: START-OF-SELECTION.',
  ]);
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
  // A clock that ticks 0.01 ms each time the parse reads it: a parse within the outline's budget then
  // takes as many steps on any machine, however busy. No t.mock, which records every call.
  const { now } = Date;
  t.after(() => {
    Date.now = now;
  });
  let time = 0;
  Date.now = () => (time += 0.01);
  const state = EditorState.create({ doc: text, extensions: abap() });
  const first = abapOutline(state);
  assert.ok(first.length > 0 && first.length < 40_000, `${first.length} entries`);
  let outline = first;
  for (let i = 0; i < 1000 && outline.length < 40_000; i++) outline = abapOutline(state);
  assert.equal(outline.length, 40_000);
  // The last entry may be a block the short parse stopped in, which ends later in the whole tree.
  const done = first.length - 1;
  assert.deepEqual(outline.slice(0, done), first.slice(0, done));
  assert.equal(outline[done]?.from, first[done]?.from);
});

it('lists type-named and enhanced methods in document order', () => {
  const definition =
    'CLASS c DEFINITION. PUBLIC SECTION. METHODS string. ENHANCEMENT 1 zenh. METHODS in_enh. ENDENHANCEMENT. ENDCLASS.';
  const implementation =
    'CLASS c IMPLEMENTATION. ENHANCEMENT 1 zenh. METHOD in_enh. ENDMETHOD. ENDENHANCEMENT. ENDCLASS.';
  assert.deepEqual(
    abapOutline(parsed(definition))[0]?.children.map((m) => m.name),
    ['string', 'in_enh'],
  );
  assert.deepEqual(
    abapOutline(parsed(implementation))[0]?.children.map((m) => m.name),
    ['in_enh'],
  );
});

it('keeps standalone enhancement declarations out of the method outline', () => {
  const source = 'ENHANCEMENT 1 zenh. METHODS foo. ENDENHANCEMENT.';
  assert.deepEqual(abapOutline(parsed(source, abap())), []);
});

it('normalizes event whitespace and exposes procedures inside enhancement sections', () => {
  const source =
    'ENHANCEMENT-SECTION s SPOTS spot. FORM f. ENDFORM. END-ENHANCEMENT-SECTION.\nAT   SELECTION-SCREEN OUTPUT. WRITE x.';
  const outline = abapOutline(parsed(source));
  assert.deepEqual(
    outline.map((entry) => entry.name),
    ['f', 'AT SELECTION-SCREEN OUTPUT'],
  );
  assert.equal(source.slice(outline[0]?.from, outline[0]?.to), 'FORM f. ENDFORM.');
});

it('keeps keyword method names and the last unfinished declaration in the outline', () => {
  const source =
    'CLASS lcl DEFINITION. PUBLIC SECTION. METHODS: run, stop, lif~stop REDEFINITION. METHODS pending';
  const methods = abapOutline(parsed(source))[0]?.children;
  assert.deepEqual(
    methods?.map((entry) => entry.name),
    ['run', 'stop', 'lif~stop', 'pending'],
  );
  assert.deepEqual(
    methods?.map((entry) => source.slice(entry.from, entry.to)),
    ['run,', 'stop,', 'lif~stop REDEFINITION.', 'pending'],
  );
});

it('names a method spelled like any keyword or operator word', () => {
  const words = [...KEYWORDS, ...CONTEXT_KEYWORDS, ...OPERATOR_WORDS];
  // A name in a class has no dash.
  for (const word of words.filter((w) => !w.includes('-'))) {
    const methods = `METHODS ${word} IMPORTING a TYPE i. METHODS: b, ${word} REDEFINITION, c.`;
    const source = `CLASS lcl DEFINITION. PUBLIC SECTION. ${methods} ENDCLASS.`;
    assert.deepEqual(
      abapOutline(parsed(source))[0]?.children.map((entry) => entry.name),
      [word, 'b', word, 'c'],
      word,
    );
  }
});

it('lists the methods in an enhancement section of a class, and none outside classes', () => {
  const section =
    'ENHANCEMENT-SECTION s SPOTS spot. METHOD in_section. ENDMETHOD. END-ENHANCEMENT-SECTION.';
  const cls = abapOutline(parsed(`CLASS c IMPLEMENTATION. ${section} ENDCLASS.`))[0];
  assert.deepEqual(
    cls?.children.map((entry) => entry.name),
    ['in_section'],
  );
  assert.deepEqual(abapOutline(parsed('FORM f. METHODS m. ENDFORM.'))[0]?.children, []);
});

it('names an event as its header does, and a block without a name yet as nothing', () => {
  const event = 'AT  SELECTION-SCREEN ON " note\n  VALUE-REQUEST FOR s-low.';
  const names = [event, 'FORM.\nENDFORM.', 'METHOD.\nENDMETHOD.', 'METHOD lif~.\nENDMETHOD.'].map(
    (source) => abapOutline(parsed(source)).map((entry) => entry.name),
  );
  assert.deepEqual(names, [
    ['AT SELECTION-SCREEN ON VALUE-REQUEST FOR s-low'],
    [''],
    [''],
    ['lif'],
  ]);
});

it('does not treat chained parameter lists inside a single METHODS declaration as methods', () => {
  const source =
    'CLASS c DEFINITION.\n  PUBLIC SECTION.\n    METHODS m1\n      IMPORTING:\n        iv_a TYPE i,\n        iv_b TYPE string.\nENDCLASS.';
  const methods = abapOutline(parsed(source))[0]?.children;
  assert.deepEqual(
    methods?.map((entry) => entry.name),
    ['m1'],
  );
  assert.equal(
    source.slice(methods?.[0]?.from, methods?.[0]?.to),
    'm1\n      IMPORTING:\n        iv_a TYPE i,\n        iv_b TYPE string.',
  );
});
