import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { AbapSchema } from 'codemirror-lang-abap';

import { completeWith, labels, linked } from './marked.ts';

const SCHEMA: AbapSchema = { tables: { MARA: ['MATNR'], MARC: ['WERKS'] } };

/** What completion offers at the mark, by the document and the schema. */
const components = (source: string): string[] => completeWith(SCHEMA, source).map((o) => o.label);

/** The components of `x` after a statement that declares it. */
const row = (statement: string, before = ''): string[] =>
  components(`${before}\n${statement}.\nx-§`);

describe('the type of a declared name', () => {
  const ls = 'DATA: BEGIN OF ls, a TYPE i, END OF ls.';

  it('is what TYPE or LIKE names, not a value', () => {
    assert.deepEqual(labels(`${ls}\nDATA x LIKE ls.\nx-§`), ['a']);
    assert.equal(labels(`${ls}\nDATA x VALUE ls.\nx-§`), null);
    // Nor the next parameter.
    assert.equal(
      labels('TYPES: BEGIN OF b, c TYPE i, END OF b.\nFORM f USING a b.\n  a-§\nENDFORM.'),
      null,
    );
  });

  it('is one outside the document where it names itself, none where names go in a circle', () => {
    assert.deepEqual(row('TYPES mara TYPE mara.\nDATA x TYPE mara'), ['MATNR']);
    assert.deepEqual(row('DATA mara LIKE marc.\nDATA marc LIKE mara.\nDATA x LIKE mara'), []);
  });

  it('is data only where a component follows: TYPE s-comp', () => {
    assert.deepEqual(components('DATA mara TYPE marc.\nDATA x TYPE mara-§.'), ['MATNR']);
    const sub = 'DATA: BEGIN OF ls, sub TYPE marc, END OF ls.';
    assert.deepEqual(components(`${sub}\nDATA x TYPE ls-sub-§.`), ['WERKS']);
  });

  it('is a range of what RANGES and SELECT-OPTIONS name', () => {
    linked(
      'DATA: BEGIN OF ls, «a» TYPE i, END OF ls.',
      'RANGES r FOR ls.',
      'SELECT-OPTIONS s FOR ls.',
      'r-low-‹a› = s-high-‹a›.',
    );
  });

  const unfinished = [
    'DATA «foo»',
    'DATA «foo» TYPE',
    'DATA «foo» LIKE',
    'DATA «foo» TYPE STANDARD TABLE OF',
    'RANGES «foo»',
    'RANGES «foo» FOR',
    'SELECT-OPTIONS «foo»',
    'SELECT-OPTIONS «foo» FOR',
  ];
  for (const text of unfinished)
    it(`may not be typed yet: ${text}`, () => {
      linked(text);
      // The end of the block ends the statement, too.
      linked('IF a = 1.', text, 'ENDIF.');
    });
});

describe('the type of an inline declaration', () => {
  const doc = [
    'TYPES: BEGIN OF ty, a TYPE i, END OF ty.',
    'DATA: BEGIN OF ls, sub TYPE ty, END OF ls.',
    'DATA lt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
    'CLASS lcx DEFINITION INHERITING FROM lcx_root. PUBLIC SECTION. DATA mv TYPE i. ENDCLASS.',
    'CLASS lcy DEFINITION INHERITING FROM lcx_root. PUBLIC SECTION. DATA my TYPE i. ENDCLASS.',
  ].join('\n');

  for (const operand of ['ls-sub', 'lt[ 1 ]', 'VALUE ty( )', 'NEW ty( )->*'])
    it(`is that of the one operand assigned: ${operand}`, () => {
      assert.deepEqual(labels(`${doc}\nDATA(x) = ${operand}.\nx-§`), ['a']);
      // The end of the block ends the statement, too.
      assert.deepEqual(labels(`${doc}\nIF a = 1.\nDATA(x) = ${operand}\nENDIF.\nx-§`), ['a']);
    });

  it('is a reference to what REF names', () => {
    assert.deepEqual(labels(`${doc}\nDATA(x) = REF #( ls ).\nx->§`), ['sub']);
    assert.equal(labels(`${doc}\nDATA(x) = REF #( ls ).\nx-§`), null);
    assert.equal(labels(`${doc}\nDATA(x) = CONV #( ls ).\nx->§`), null);
  });

  const larger = [
    'ls-sub + 1',
    'ls-sub MOD 2',
    'ls-sub+1(2)',
    'ls-sub && `x`',
    'lt[ 1 ] + 1',
    'REF #( ls )->sub',
    'REF #( ls-sub + 1 )',
    'REF ( )',
    'REF',
    '',
  ];
  for (const expression of larger)
    it(`is unknown for another expression: ${expression || 'none'}`, () => {
      const source = `${doc}\nDATA(x) = ${expression}.\nx`;
      assert.equal(labels(`${source}-§`), null);
      assert.equal(labels(`${source}->§`), null);
    });

  for (const [classes, members] of [
    ['lcx', ['mv']],
    ['lcx lcy', null],
    ['', null],
  ] as const)
    it(`is the class CATCH names, if it is one: ${classes || 'none'}`, () =>
      assert.deepEqual(
        labels(`${doc}\nTRY.\nCATCH ${classes} INTO DATA(x).\n  x->§\nENDTRY.`),
        members,
      ));

  it('is unknown in an unfinished LOOP, which declares the name all the same', () => {
    linked('LOOP AT INTO DATA(«foo»).', '  WRITE ‹foo›.', 'ENDLOOP.');
    linked('READ TABLE INTO DATA(«foo»).', 'WRITE ‹foo›.');
  });

  it('is not the table row for LOOP AT ... GROUP BY ... INTO DATA(grp)', () => {
    assert.equal(
      labels(
        'TYPES: BEGIN OF ty, a TYPE i, END OF ty.\nDATA lt TYPE TABLE OF ty.\nLOOP AT lt INTO DATA(ls) GROUP BY ls-a INTO DATA(grp).\n  grp-§\nENDLOOP.',
      ),
      null,
    );
  });
});

describe('the row a SELECT gives an inline declaration', () => {
  const single = [
    'SELECT * FROM mara INTO @DATA(x)',
    'SELECT * FROM mara INTO DATA(x)',
    'SELECT * FROM mara INTO TABLE @DATA(x)',
    'SELECT FROM mara FIELDS * INTO @DATA(x)',
    'SELECT DISTINCT * FROM mara INTO TABLE @DATA(x)',
    'WITH +c AS ( SELECT werks FROM marc ) SELECT * FROM mara INTO TABLE @DATA(x)',
  ];
  for (const query of single)
    it(`is the table’s where it selects all of one: ${query}`, () =>
      assert.deepEqual(row(query), ['MATNR']));

  const others = [
    'SELECT matnr FROM mara INTO @DATA(x)',
    'SELECT -matnr AS m FROM mara INTO @DATA(x)',
    'SELECT matnr * 2 AS m FROM mara INTO @DATA(x)',
    'SELECT * FROM mara AS a INNER JOIN marc AS b ON a~matnr = b~matnr INTO @DATA(x)',
    'SELECT * FROM mara UNION SELECT * FROM marc INTO TABLE @DATA(x)',
    'SELECT * FROM (tab) INTO @DATA(x)',
    'SELECT * FROM (tab) INNER JOIN mara AS a ON a~matnr = 1 INTO @DATA(x)',
    // Not finished: the table or what stands before the star is missing.
    'SELECT * INTO TABLE @DATA(x)',
    '* INTO DATA(x)',
  ];
  for (const query of others)
    it(`is unknown for other queries: ${query}`, () => assert.deepEqual(row(` ${query}`), []));

  it('is not a type of the document that has the table’s name', () =>
    assert.deepEqual(
      row('SELECT * FROM mara INTO @DATA(x)', 'TYPES: BEGIN OF mara, own TYPE i, END OF mara.'),
      ['MATNR'],
    ));
});
