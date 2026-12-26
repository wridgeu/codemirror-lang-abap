import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext } from '@codemirror/autocomplete';
import { PLSQL, sql } from '@codemirror/lang-sql';

import { abapCompletion } from '../src/complete.ts';
import { abapWithSql } from '../src/sql.ts';
import { at, inMethod, labels, linked, names, options } from './marked.ts';

describe('a declared name', () => {
  const global: [declaration: string, type: string][] = [
    ['DATA foo TYPE i.', 'variable'],
    ['STATICS foo TYPE i.', 'variable'],
    ['CONSTANTS foo TYPE i VALUE 1.', 'constant'],
    ['TYPES foo TYPE i.', 'type'],
    ['PARAMETERS foo TYPE i.', 'variable'],
    ['PARAMETER foo TYPE i.', 'variable'],
    ['SELECT-OPTIONS foo FOR bar.', 'variable'],
    ['RANGES foo FOR bar.', 'variable'],
    ['FIELD-SYMBOLS <foo> TYPE i.', 'variable'],
    ['TABLES foo.', 'variable'],
    ['NODES foo.', 'variable'],
    ['DATA(foo) = 1.', 'variable'],
    ['CLASS foo DEFINITION. ENDCLASS.', 'class'],
    ['CLASS foo DEFINITION DEFERRED.', 'class'],
    ['INTERFACE foo. ENDINTERFACE.', 'interface'],
    ['INTERFACE foo LOAD.', 'interface'],
    ['FORM foo. ENDFORM.', 'function'],
    ['FUNCTION foo. ENDFUNCTION.', 'function'],
    ['MODULE foo INPUT. ENDMODULE.', 'function'],
    ['DEFINE foo. END-OF-DEFINITION.', 'function'],
  ];
  for (const [declaration, type] of global)
    it(`is offered as ${type}: ${declaration}`, () => {
      const name = declaration.includes('<foo>') ? '<foo>' : 'foo';
      assert.ok(options(`${declaration}\n§`)?.includes(`${name}:${type}`));
    });

  const members: [declaration: string, type: string][] = [
    ['DATA foo TYPE i.', 'property'],
    ['CLASS-DATA foo TYPE i.', 'property'],
    ['CONSTANTS foo TYPE i VALUE 1.', 'constant'],
    ['TYPES foo TYPE i.', 'type'],
    ['METHODS foo.', 'method'],
    ['CLASS-METHODS foo.', 'method'],
    ['EVENTS foo.', 'event'],
    ['CLASS-EVENTS foo.', 'event'],
  ];
  for (const [declaration, type] of members)
    it(`is offered as ${type} in its class: ${declaration}`, () =>
      assert.ok(options(inMethod(declaration, '§').join('\n'))?.includes(`foo:${type}`)));

  it('is none in an implementation, and none in a statement that declares nothing', () => {
    assert.deepEqual(names('CLASS lcl IMPLEMENTATION. ENDCLASS.\n§'), []);
    assert.deepEqual(names('WRITE: BEGIN OF ls, a, END OF ls.\n§'), []);
  });

  it('is none in native SQL, also where a SQL parser reads it', () => {
    const { state, pos } = at(
      'EXEC SQL.\n  DATA foo;\nENDEXEC.\n§',
      abapWithSql(sql({ dialect: PLSQL })),
    );
    const result = abapCompletion(new CompletionContext(state, pos, true));
    assert.ok(result && 'options' in result && result.options.length > 100);
    assert.ok(!result.options.some((o) => o.label === 'foo'));
  });

  it('is that of data where a macro has the same', () => {
    linked('DEFINE foo. END-OF-DEFINITION.', 'DATA «foo» TYPE i.', 'WRITE ‹foo›.');
    linked('DEFINE «foo». END-OF-DEFINITION.', '‹foo› 1.');
  });
});

describe('an unfinished declaration', () => {
  // None of these throws or hides the names after it.
  const unfinished = [
    'DATA( ) = 1.',
    'DATA: BEGIN OF.',
    'DATA: BEGIN OF, a TYPE i, END OF.',
    'TYPES: BEGIN OF ENUM e STRUCTURE, a, END OF ENUM e.',
    'TYPES: BEGIN OF ENUM e STRUCTURE s, a, END OF ENUM e STRUCTURE.',
    'METHODS.',
    'ALIASES a.',
    'INTERFACES.',
    'CLASS. ENDCLASS.',
    'INTERFACE. ENDINTERFACE.',
    'FORM. ENDFORM.',
    'DEFINE. END-OF-DEFINITION.',
  ];
  for (const text of unfinished)
    it(`hides no other: ${text}`, () => linked(text, 'DATA «foo» TYPE i.', 'WRITE ‹foo›.'));

  for (const header of ['FORM', 'METHOD', 'METHOD lif~', 'FUNCTION', 'MODULE'])
    it(`hides no name in its block: ${header}`, () => {
      const end = `END${header.split(' ')[0]}.`;
      linked(`${header}.`, '  DATA «foo» TYPE i.', '  WRITE ‹foo›.', end);
    });

  for (const text of [
    'CLASS',
    'CLASS «foo»',
    'FORM',
    'FORM «foo»',
    'FORM «foo» USING',
    'METHOD foo',
  ])
    it(`may end the document: ${text}`, () =>
      linked(...(text.includes('«') ? [text] : ['DATA «bar» TYPE i.', 'WRITE ‹bar›.', text])));
});

/** As linked, in a FORM: a name is seen there only after the statement that declares it. */
const inForm = (...lines: string[]) => linked('FORM f.', ...lines, 'ENDFORM.');

describe('structures', () => {
  it('have the components they hold, not those of one without a name', () => {
    const ls = 'DATA: BEGIN OF ls, a TYPE i, BEGIN OF, b TYPE i, END OF, c TYPE i, END OF ls.';
    assert.deepEqual(labels(`${ls}\nls-§`), ['a', 'c']);
    assert.deepEqual(names('DATA: BEGIN OF, foo TYPE i, END OF.\n§'), ['foo']);
  });

  it('have no component for an INCLUDE that is not finished', () => {
    const ls = 'DATA BEGIN OF ls.\nINCLUDE TYPE.\nDATA a TYPE i.\nDATA END OF ls.\nls-§';
    assert.deepEqual(labels(ls), ['a']);
    const ty = 'TYPES: BEGIN OF ty, b TYPE i, END OF ty.\n';
    assert.deepEqual(labels(ty + ls.replace('DATA a TYPE i.', 'INCLUDE TYPE ty AS grp.')), [
      'b',
      'grp',
    ]);
  });

  it('that are not closed hold no component of a statement after them, but its declarations', () => {
    const unclosed = 'DATA: BEGIN OF ls, a TYPE i.';
    linked('METHOD m.', unclosed, 'DATA(«foo») = 1.', 'WRITE ‹foo›.', 'ENDMETHOD.');
    linked('METHOD m.', unclosed, 'TYPES «foo» TYPE i.', 'x = CONV ‹foo›( 1 ).', 'ENDMETHOD.');
    assert.deepEqual(labels(`${unclosed}\nTYPES b TYPE i.\nCLEAR c.\nls-§`), ['a']);
  });

  it('that are not closed leave a name declared inline to what follows its statement', () =>
    linked(
      'DATA «foo» TYPE i.',
      'METHOD m.',
      '  DATA: BEGIN OF ls, a TYPE i.',
      '  x = lo->get( DATA(foo) ) + ‹foo›.',
      '  WRITE foo.',
      'ENDMETHOD.',
    ));

  it('of a COMMON PART and of a selection screen block only hold declarations', () => {
    linked('DATA: BEGIN OF COMMON PART c, «foo» TYPE i, END OF COMMON PART c.', 'WRITE ‹foo›.');
    linked(
      'SELECTION-SCREEN: BEGIN OF BLOCK b1, BEGIN OF BLOCK b2.',
      'PARAMETERS «foo» TYPE i.',
      'SELECTION-SCREEN: END OF BLOCK b2, END OF BLOCK b1.',
      'WRITE ‹foo›.',
    );
  });

  it('are named again by their END, also a mesh and an enumeration with its structure', () => {
    inForm('DATA: BEGIN OF «foo», a TYPE i, END OF ‹foo›.');
    inForm('TYPES: BEGIN OF MESH «foo», a TYPE ta, END OF MESH ‹foo›.');
    inForm('TYPES: BEGIN OF ENUM «foo» STRUCTURE s, a, END OF ENUM ‹foo› STRUCTURE s.');
    inForm(
      'TYPES: BEGIN OF ENUM e STRUCTURE «foo», a, END OF ENUM e STRUCTURE ‹foo›.',
      'WRITE ‹foo›-a.',
    );
  });

  it('of an enumeration that is not closed hold no value of a statement after it', () => {
    const unclosed = 'TYPES: BEGIN OF ENUM e, a, b.';
    assert.deepEqual(names(`${unclosed}\nDATA foo TYPE i.\nCLEAR c.\n§`).toSorted(), [
      'a',
      'b',
      'e',
      'foo',
    ]);
  });

  it('of an enumeration need a name to hold its values', () =>
    assert.deepEqual(names('TYPES: BEGIN OF ENUM e STRUCTURE, a, END OF ENUM e.\n§'), ['a', 'e']));
});

describe('parameters', () => {
  it('of a method are typed with TYPE or LIKE; the next method in a chain is none', () => {
    const code = '‹foo› = 1.';
    linked(...inMethod('METHODS run IMPORTING «foo» TYPE i.', code));
    linked(...inMethod('METHODS run IMPORTING «foo» LIKE sy-index.', code));
    linked(...inMethod('METHODS run IMPORTING a TYPE i «foo» LIKE sy-index.', code));
    linked(...inMethod('METHODS run EXPORTING VALUE(«foo») TYPE i.', code));
    linked(...inMethod('METHODS run CHANGING REFERENCE(«foo») TYPE i.', code));
    assert.ok(options(inMethod('METHODS: run, foo.', '§').join('\n'))?.includes('foo:method'));
    // Chained parameter lists inside a single METHODS declaration do not declare extra methods.
    const chainedParams = inMethod(
      'METHODS run IMPORTING: iv_a TYPE i, iv_b TYPE string.',
      'me->§',
    );
    assert.deepEqual(labels(chainedParams.join('\n')), ['run']);
    const insideChained = options(
      inMethod('METHODS run IMPORTING: iv_a TYPE i, iv_b TYPE string.', '§').join('\n'),
    );
    assert.ok(insideChained?.includes('iv_a:variable') && insideChained.includes('iv_b:variable'));
    // A second colon after TYPE does not start a new variable declaration.
    assert.equal(options('DATA: a TYPE :ty, b TYPE i.\n§')?.includes('ty:variable'), false);
  });

  it('of an event handler are those it lists, with no type', () => {
    const handler = 'METHODS: run FOR EVENT e OF c IMPORTING «foo» sender, bar.';
    linked(...inMethod(handler, '‹foo› = sender.'));
    linked(...inMethod(handler.replace('«foo» sender', 'foo «sender»'), 'foo = ‹sender›.'));
    const all = options(inMethod(handler.replaceAll(/[«»]/gu, ''), '§').join('\n'));
    assert.ok(all?.includes('sender:variable') && all.includes('bar:method'));
  });

  it('of an event handler are not the words of a statement after it', () => {
    const doc = inMethod('METHODS run FOR EVENT e OF c IMPORTING foo METHODS bar.', '§');
    const all = options(doc.join('\n'));
    assert.ok(all?.includes('foo:variable') && !all.some((o) => o.startsWith('bar:')));
  });

  it('that return a value are those after RETURNING, whatever their names', () => {
    const doc = inMethod(
      'TYPES: BEGIN OF ty, a TYPE i, END OF ty. METHODS get IMPORTING returning TYPE i foo TYPE i RETURNING VALUE(rs) TYPE ty.',
      'DATA(x) = get( returning = 1 foo = 2 ). x-§',
    );
    assert.deepEqual(labels(doc.join('\n')), ['a']);
    const code = doc.join('\n').replace('RETURNING VALUE(rs)', 'EXPORTING es');
    assert.equal(labels(code), null);
  });

  const forms: [header: string, parameters: string[]][] = [
    ['USING a b CHANGING c d', ['a', 'b', 'c', 'd']],
    ['USING VALUE(a) TYPE i b LIKE c', ['a', 'b']],
    ['TABLES a STRUCTURE s b USING c', ['a', 'b', 'c']],
    ['USING a TYPE STANDARD TABLE b', ['a', 'b']],
    ['USING a TYPE STANDARD TABLE OF t WITH DEFAULT KEY b', ['a', 'b']],
    ['USING a TYPE lcl=>ty b', ['a', 'b']],
    ['USING a TYPE SORTED TABLE OF t WITH UNIQUE KEY k l CHANGING b', ['a', 'b']],
    ['USING a RAISING zcx b', ['a']],
  ];
  for (const [header, parameters] of forms)
    it(`of a FORM may have no type: ${header}`, () =>
      assert.deepEqual(names(`FORM foo ${header}.\n  §\nENDFORM.`), [...parameters, 'foo']));
});
