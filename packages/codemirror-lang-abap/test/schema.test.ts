import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext, type CompletionSource } from '@codemirror/autocomplete';
import { PLSQL, sql } from '@codemirror/lang-sql';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';

import { abap, abapLanguage, type AbapSchema, abapSchemaCompletionSource } from '../src/index.ts';
import { abapWithSql } from '../src/sql.ts';

const SCHEMA: AbapSchema = {
  tables: {
    MARA: ['MATNR', { label: 'MTART', detail: 'Material type' }, 'MEINS'],
    MAKT: ['MATNR', 'SPRAS', 'MAKTX'],
  },
  types: ['MATNR', { label: 'WERKS_D', detail: 'Plant', info: '4-char plant key' }],
};

function complete(marked: string, schema: AbapSchema = SCHEMA, explicit = true) {
  const pos = marked.indexOf('§');
  assert.ok(pos >= 0, 'missing cursor mark §');
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const state = EditorState.create({ doc, extensions: [abap({ schema })] });
  ensureSyntaxTree(state, doc.length, 5000);
  const sources = state.languageDataAt<CompletionSource>('autocomplete', pos);
  const context = new CompletionContext(state, pos, explicit);
  const options = [];
  for (const source of sources) {
    const res = source(context);
    if (res && !('then' in res)) options.push(...res.options);
  }
  return options;
}

function schemaOnly(marked: string, schema: AbapSchema = SCHEMA, explicit = true) {
  const pos = marked.indexOf('§');
  assert.ok(pos >= 0, 'missing cursor mark §');
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const state = EditorState.create({ doc, extensions: [abapLanguage] });
  ensureSyntaxTree(state, doc.length, 5000);
  const res = abapSchemaCompletionSource(schema)(new CompletionContext(state, pos, explicit));
  return res && !('then' in res) ? res.options : null;
}

describe('abapSchemaCompletionSource', () => {
  it('completes tables after FROM and JOIN even when a local variable has the same name', () => {
    const doc = 'DATA mara TYPE i.\nSELECT * FROM §';
    const labels = schemaOnly(doc)?.map((o) => o.label);
    assert.deepEqual(labels, ['MARA', 'MAKT']);

    const joinDoc = 'SELECT * FROM mara INNER JOIN §';
    assert.deepEqual(
      schemaOnly(joinDoc)?.map((o) => o.label),
      ['MARA', 'MAKT'],
    );

    // INHERITING FROM expects a class, not a DDIC table.
    assert.equal(schemaOnly('CLASS c DEFINITION INHERITING FROM §'), null);
  });

  it('completes DDIC types and tables in TYPE/LIKE positions without duplicating document types', () => {
    const doc = 'TYPES mara TYPE i.\nDATA lv TYPE §';
    const options = schemaOnly(doc) ?? [];
    assert.deepEqual(
      options.map((o) => o.label),
      ['MAKT', 'MATNR', 'WERKS_D'],
    );
    const werks = options.find((o) => o.label === 'WERKS_D');
    assert.equal(werks?.detail, 'Plant');
    assert.equal(werks?.info, '4-char plant key');

    assert.deepEqual(
      schemaOnly('DATA lt TYPE STANDARD TABLE OF §')?.map((o) => o.label),
      ['MARA', 'MAKT', 'MATNR', 'WERKS_D'],
    );
  });

  it('completes fields after TYPE table-, typed variables, table expressions, and FOR binders', () => {
    assert.deepEqual(
      schemaOnly('DATA lv TYPE mara-§')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    const mtart = schemaOnly('DATA lv TYPE mara-§')?.find((o) => o.label === 'MTART');
    assert.equal(mtart?.detail, 'Material type');

    const varDoc = [
      'DATA ls TYPE mara.',
      'DATA lt TYPE STANDARD TABLE OF mara WITH EMPTY KEY.',
      'LOOP AT lt INTO DATA(wa).',
      '  WRITE ls-§.',
      'ENDLOOP.',
    ].join('\n');
    assert.deepEqual(
      schemaOnly(varDoc)?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(varDoc.replace('ls-§', 'wa-§'))?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(varDoc.replace('ls-§', 'lt[ 1 ]-§'))?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'DATA lt TYPE STANDARD TABLE OF mara WITH EMPTY KEY.\nDATA(x) = VALUE string_table( FOR r IN lt ( r-§ ) ).',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
  });

  it('lets document-declared structures and interfaces win over schema tables', () => {
    const structDoc = [
      'TYPES: BEGIN OF mara, custom TYPE i, END OF mara.',
      'DATA ls TYPE mara.',
      'WRITE ls-§.',
    ].join('\n');
    assert.equal(schemaOnly(structDoc), null);
    assert.deepEqual(
      complete(structDoc).map((o) => o.label),
      ['custom'],
    );

    const intfDoc = [
      'INTERFACE mara.',
      '  DATA x TYPE i.',
      'ENDINTERFACE.',
      'DATA v TYPE mara~§',
    ].join('\n');
    assert.equal(schemaOnly(intfDoc), null);
  });

  it('completes alias~ and table~ in SELECT and unqualified fields only for a single source', () => {
    const joinDoc = [
      'SELECT m~matnr, k~maktx',
      '  FROM mara AS m',
      '  INNER JOIN makt AS k ON m~matnr = k~matnr',
      '  WHERE m~§',
    ].join('\n');
    assert.deepEqual(
      schemaOnly(joinDoc)?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(joinDoc.replace('m~§', 'k~§'))?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    // Multi-table join: no unqualified fields in WHERE.
    assert.equal(schemaOnly(joinDoc.replace('m~§', '§')), null);

    // Single-table SELECT: unqualified fields in WHERE and FIELDS.
    const singleDoc = 'SELECT matnr FROM mara WHERE §';
    assert.deepEqual(
      schemaOnly(singleDoc)?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Host variable marker `@`: do not offer columns.
    assert.equal(schemaOnly('SELECT matnr FROM mara WHERE matnr = @§'), null);
  });

  it('skips comments, literals, inline declaration names, and embedded SQL bodies', () => {
    assert.equal(schemaOnly('SELECT * FROM mara " §'), null);
    assert.equal(schemaOnly("DATA x TYPE string VALUE '§'."), null);
    assert.equal(schemaOnly('SELECT * FROM mara INTO @DATA(§).'), null);
    assert.equal(schemaOnly('EXEC SQL.\n  SELECT * FROM §\nENDEXEC.'), null);
    const amdp = [
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '  SELECT * FROM §',
      'ENDMETHOD.',
    ].join('\n');
    assert.equal(schemaOnly(amdp), null);

    // With abapWithSql, schema completion stays in ABAP regions only.
    const mixed = EditorState.create({
      doc: amdp.replace('§', ''),
      extensions: [abapWithSql(sql({ dialect: PLSQL }), { schema: SCHEMA })],
    });
    ensureSyntaxTree(mixed, mixed.doc.length, 5000);
    const sqlPos = amdp.indexOf('§');
    const sources = mixed.languageDataAt<CompletionSource>('autocomplete', sqlPos);
    assert.ok(sources.length > 0);
  });
});
