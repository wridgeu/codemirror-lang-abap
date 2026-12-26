import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext, type CompletionSource } from '@codemirror/autocomplete';
import { PLSQL, sql } from '@codemirror/lang-sql';

import { abapLanguage, type AbapSchema, abapSchemaCompletionSource } from '../src/index.ts';
import { abapWithSql } from '../src/sql.ts';
import { completeWith } from './marked.ts';
import { parsed } from './parsed.ts';

const SCHEMA: AbapSchema = {
  tables: {
    MARA: ['MATNR', { label: 'MTART', detail: 'Material type' }, 'MEINS'],
    MAKT: ['MATNR', 'SPRAS', 'MAKTX'],
  },
  types: ['MATNR', { label: 'WERKS_D', detail: 'Plant', info: '4-char plant key' }],
};

const complete = (marked: string, schema: AbapSchema = SCHEMA, explicit = true) =>
  completeWith(schema, marked, explicit);

function schemaResult(marked: string, schema: AbapSchema = SCHEMA, explicit = true) {
  const pos = marked.indexOf('§');
  assert.ok(pos >= 0, 'missing cursor mark §');
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const state = parsed(doc, abapLanguage);
  const res = abapSchemaCompletionSource(schema)(new CompletionContext(state, pos, explicit));
  assert.ok(!res || !('then' in res), 'schema completion must be synchronous');
  return res;
}

function schemaOnly(marked: string, schema: AbapSchema = SCHEMA, explicit = true) {
  const res = schemaResult(marked, schema, explicit);
  return res?.options ?? null;
}

const offered = (marked: string, explicit = true) =>
  schemaOnly(marked, SCHEMA, explicit)?.map((option) => option.label);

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

  it('completes types after each kind of table, but not after what follows a type', () => {
    for (const kind of [
      'STANDARD TABLE OF',
      'SORTED TABLE OF',
      'HASHED TABLE OF',
      'ANY TABLE OF',
      'INDEX TABLE OF',
      'TABLE OF REF TO',
      'RANGE OF',
      'LINE OF',
      '##NEEDED',
      '" of the dictionary\n',
    ]) {
      const labels = offered(`TYPES t TYPE ${kind} §`);
      assert.deepEqual(labels, ['MARA', 'MAKT', 'MATNR', 'WERKS_D'], kind);
    }
    for (const source of [
      'METHODS m IMPORTING t TYPE STANDARD TABLE OPTIONAL §',
      'DATA type §',
      'TABLE §',
      '§',
      '\n§\nWRITE x.',
    ]) {
      assert.equal(offered(source), undefined, source);
    }
    assert.deepEqual(offered('TYPES t TYPE ANY TABLE OF mara.\nDATA x TYPE LINE OF t-§.'), [
      'MATNR',
      'MTART',
      'MEINS',
    ]);
  });

  it('completes types after TYPE where it takes one, not where it takes data', () => {
    const types = ['MARA', 'MAKT', 'MATNR', 'WERKS_D'];
    for (const source of [
      'CREATE DATA ref TYPE §',
      'ASSIGN a TO <f> CASTING TYPE §',
      'CASE TYPE OF ref.\n  WHEN TYPE §',
    ]) {
      assert.deepEqual(offered(source), types, source);
    }
    for (const source of [
      'MESSAGE a TYPE §',
      'MESSAGE ID a TYPE mara-§',
      "MESSAGE a TYPE 'S' DISPLAY LIKE §",
      'RAISE EXCEPTION NEW lcx( MESSAGE ID a TYPE §',
      'DESCRIBE FIELD a TYPE §',
      'CASE TYPE OF §',
      'CREATE DATA ref TYPE HANDLE §',
    ]) {
      assert.equal(offered(source), undefined, source);
    }
  });

  it('waits for a letter or a selector unless asked explicitly', () => {
    assert.equal(offered('SELECT * FROM §.', false), undefined);
    assert.deepEqual(offered('SELECT * FROM m§.', false), ['MARA', 'MAKT']);
    assert.deepEqual(offered('SELECT m~§ FROM mara AS m.', false), ['MATNR', 'MTART', 'MEINS']);
  });

  it('completes fields of what a selector follows, whatever stands before it', () => {
    const fields = ['MATNR', 'MTART', 'MEINS'];
    const lif = [
      'INTERFACE lif.',
      '  TYPES ty TYPE mara.',
      '  DATA attr TYPE mara.',
      '  METHODS get RETURNING VALUE(r) TYPE mara.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif.',
      '    METHODS run.',
      'ENDCLASS.',
      'DATA: lo TYPE REF TO lif, lc TYPE REF TO lcl.',
      '',
    ].join('\n');
    assert.deepEqual(offered(`${lif}DATA x TYPE lif=>ty-§.`), fields);
    assert.deepEqual(offered(`${lif}DATA x LIKE lo->attr-§.`), fields);
    assert.deepEqual(offered(`${lif}x = lc->lif~attr-§.`), fields);
    assert.deepEqual(offered(`${lif}x = lo->get( )-§.`), fields);
    assert.deepEqual(
      offered(
        `${lif}CLASS lcl IMPLEMENTATION.\nMETHOD run.\nx = lif~attr-§.\nENDMETHOD.\nENDCLASS.`,
      ),
      fields,
    );
    for (const source of [
      `${lif}x = lo->attr=>§.`,
      `${lif}DATA mara TYPE REF TO lcl.\nx = mara->lif~§.`,
      'DATA x TYPE mara-matnr-§.',
      'DATA x LIKE mara->§.',
      'SELECT * FROM makt INTO TABLE lt WHERE matnr LIKE mara-§.',
      'mara-§',
      "x = 'mara'->§",
    ]) {
      assert.equal(offered(source), undefined, source);
    }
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

  it('skips comments, literals, inline declaration names, and embedded SQL bodies', async () => {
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
    const mixedDoc = `${amdp}\nSELECT * FROM §.`;
    const sqlPos = mixedDoc.indexOf('§');
    const abapPos = mixedDoc.lastIndexOf('§') - 1;
    const mixed = parsed(
      mixedDoc.replaceAll('§', ''),
      abapWithSql(sql({ dialect: PLSQL }), { schema: SCHEMA }),
    );
    async function labelsAt(pos: number) {
      const sources = mixed.languageDataAt<CompletionSource>('autocomplete', pos);
      assert.ok(sources.length > 0, 'expected a completion source at the cursor');
      const results = await Promise.all(
        sources.map((src) => src(new CompletionContext(mixed, pos, true))),
      );
      return new Set(results.flatMap((res) => res?.options.map((o) => o.label) ?? []));
    }
    const sqlLabels = await labelsAt(sqlPos);
    assert.ok(!sqlLabels.has('MARA') && !sqlLabels.has('MAKT'));
    const abapLabels = await labelsAt(abapPos);
    assert.ok(abapLabels.has('MARA') && abapLabels.has('MAKT'));
  });

  it('handles uppercase paths, SELECT * INTO TABLE, AS aliases, self-joins, non-SQL FROM, and scalar types', () => {
    // Uppercase identifiers and table expressions.
    assert.deepEqual(
      schemaOnly('DATA LT TYPE TABLE OF MARA.\nWRITE LT[ 1 ]-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Inline SELECT * INTO TABLE @DATA(lt) and LIKE / REF TO dereference.
    assert.deepEqual(
      schemaOnly('SELECT * FROM mara INTO TABLE @DATA(lt).\nWRITE lt[ 1 ]-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly('DATA ls LIKE mara.\nWRITE ls-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly('DATA lr TYPE REF TO mara.\nWRITE lr->*-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // LIKE ls- and TYPE ty_alias- fall through to external type; local scalar TYPES mara blocks MARA fields.
    assert.deepEqual(
      schemaOnly('DATA ls TYPE mara.\nDATA lv LIKE ls-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly('TYPES ty_mat TYPE mara.\nDATA lv TYPE ty_mat-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.equal(schemaOnly('TYPES mara TYPE i.\nDATA lv TYPE mara-§.'), null);
    assert.deepEqual(
      complete('DATA: BEGIN OF mara, x TYPE i, END OF mara.\nDATA lv TYPE mara-§.').map(
        (o) => o.label,
      ),
      ['x'],
    );

    // Work areas for dictionary structures, whatever the document's types are called, and FORM tables.
    for (const doc of [
      'TYPES mara TYPE i.\nTABLES: makt, mara.\nWRITE mara-§.',
      'NODES mara.\nWRITE mara-§.',
      'TABLES mara.\nDATA ls LIKE mara.\nWRITE ls-§.',
      'FORM f TABLES rows STRUCTURE mara USING p TYPE makt.\nWRITE rows-§.\nENDFORM.',
    ]) {
      assert.deepEqual(
        schemaOnly(doc)?.map((o) => o.label),
        ['MATNR', 'MTART', 'MEINS'],
        doc,
      );
    }

    // Projection after AS alias resumes; self-join suppresses unqualified fields.
    assert.deepEqual(
      schemaOnly('SELECT FROM mara FIELDS matnr AS x, §')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.equal(schemaOnly('SELECT FROM mara FIELDS matnr AS §'), null);
    assert.equal(
      schemaOnly('SELECT FROM mara AS a JOIN mara AS b ON a~matnr = b~matnr FIELDS §'),
      null,
    );
  });

  it('guards non-SQL FROM, validFor ~, case-variant keys, and malformed schemas', () => {
    // Non-SQL FROM does not offer DDIC tables; SQL DELETE FROM does.
    assert.equal(schemaOnly('READ TABLE lt FROM §'), null);
    assert.equal(schemaOnly('LOOP AT lt FROM §'), null);
    assert.equal(schemaOnly('SUBTRACT 1 FROM §'), null);
    assert.equal(schemaOnly('DELETE lt FROM §'), null);
    assert.deepEqual(
      schemaOnly('DELETE FROM §')?.map((o) => o.label),
      ['MARA', 'MAKT'],
    );

    // Plain-word validFor excludes `~` so typing `m~` re-queries.
    const state = parsed('SELECT FROM mara AS m FIELDS m', abapLanguage);
    const res = abapSchemaCompletionSource(SCHEMA)(
      new CompletionContext(state, state.doc.length, true),
    );
    assert.ok(res && !('then' in res) && res.validFor instanceof RegExp);
    assert.equal(res.validFor.test('m~'), false);

    // Case-variant duplicate keys and malformed JS/JSON inputs do not duplicate or throw.
    const dup = {
      tables: { mara: ['A'], MARA: ['B'], BAD: null as never, OBJ: {} as never },
      types: [{} as never, { label: 123 as never }, 'WERKS_D'],
    };
    assert.deepEqual(
      schemaOnly('SELECT * FROM §', dup)?.map((o) => o.label),
      ['mara', 'BAD', 'OBJ'],
    );
    assert.deepEqual(
      schemaOnly('DATA x TYPE mara-§', dup)?.map((o) => o.label),
      ['A'],
    );
    assert.deepEqual(
      schemaOnly('DATA x TYPE §', { tables: null as never, types: ['ty'] })?.map((o) => o.label),
      ['ty'],
    );
    assert.equal(schemaOnly('SELECT * FROM §', null as never), null);
    assert.equal(schemaOnly('SELECT * FROM §', 42 as never), null);
  });

  it('handles subqueries, keyword-prefix names, class-local types, SQL LIKE, and SELECT multiplication', () => {
    // Multiplication in SELECT is not SELECT *.
    assert.equal(
      schemaOnly('SELECT qty * 2 AS doubled FROM mara INTO TABLE @DATA(lt).\nWRITE lt[ 1 ]-§.'),
      null,
    );
    assert.equal(
      schemaOnly(
        'SELECT matnr FROM mara WHERE qty = 2 * 3 INTO TABLE @DATA(lt).\nWRITE lt[ 1 ]-§.',
      ),
      null,
    );
    // Same-named INTO @DATA(mara) still resolves MARA fields.
    assert.deepEqual(
      schemaOnly('SELECT SINGLE * FROM mara INTO @DATA(mara).\nWRITE mara-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Nested SELECT subquery uses inner alias and table, not outer.
    const subDoc =
      'SELECT FROM mara AS m FIELDS m~matnr WHERE EXISTS ( SELECT * FROM makt AS m WHERE m~§ ).';
    assert.deepEqual(
      schemaOnly(subDoc)?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.deepEqual(
      schemaOnly('SELECT * FROM mara WHERE matnr IN ( SELECT matnr FROM makt WHERE § )')?.map(
        (o) => o.label,
      ),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    // Keyword-prefix variable names (`line-`), `lr->` without `*-`, and `REF TO` type alias.
    assert.deepEqual(
      schemaOnly('DATA line TYPE mara.\nWRITE line-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly('TYPES ty TYPE mara.\nDATA lr TYPE REF TO ty.\nWRITE lr->*-§.')?.map(
        (o) => o.label,
      ),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly('DATA lr TYPE REF TO mara.\nWRITE lr->§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Class-local scalar type shadows DDIC; multi-segment TYPE chain works; untyped DATA under LIKE does not leak.
    const clsDoc = [
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    TYPES mara TYPE i.',
      '    METHODS m.',
      'ENDCLASS.',
      'CLASS c IMPLEMENTATION.',
      '  METHOD m.',
      '    DATA lv TYPE mara-§.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(schemaOnly(clsDoc), null);
    assert.deepEqual(
      schemaOnly(
        'TYPES: BEGIN OF ty_o, inner TYPE mara, END OF ty_o.\nDATA ty_o TYPE i.\nDATA lv TYPE ty_o-inner-§.',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.equal(schemaOnly('DATA mara.\nDATA lv LIKE mara-§.'), null);
  });

  it('excludes SQL LIKE predicates and isolates DDIC types from same-named DATA variables', () => {
    // SQL WHERE LIKE predicate does not suggest DDIC types (SELECT, UPDATE, DELETE, parenthesized, @( )).
    assert.equal(schemaOnly('SELECT FROM mara FIELDS matnr WHERE matnr LIKE §.'), null);
    assert.equal(schemaOnly('DELETE FROM mara WHERE matnr LIKE §.'), null);
    assert.equal(schemaOnly('UPDATE mara SET matnr = @x WHERE matnr LIKE §.'), null);
    assert.equal(schemaOnly('SELECT * FROM mara WHERE ( matnr LIKE § ).'), null);
    assert.equal(schemaOnly('SELECT * FROM mara WHERE ( matnr = @( lv + § ) ).'), null);

    // Same-named DATA variables do not shadow DDIC types or SELECT * sources.
    assert.deepEqual(
      schemaOnly('DATA mara TYPE makt.\nDATA ls TYPE mara.\nWRITE ls-§.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly('DATA mara TYPE makt.\nDATA lr TYPE REF TO mara.\nWRITE lr->§.')?.map(
        (o) => o.label,
      ),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      complete(
        'DATA: BEGIN OF mara, x TYPE i, END OF mara.\nSELECT SINGLE * FROM mara INTO @DATA(ls).\nWRITE ls-§.',
      ).map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Plain LIKE checks data namespace (does not duplicate local DATA mara).
    assert.deepEqual(
      schemaOnly('DATA mara TYPE i.\nDATA lv LIKE §.')?.map((o) => o.label),
      ['MAKT', 'MATNR', 'WERKS_D'],
    );
  });

  it('offers fields in grouping and sorting positions but not in output targets', () => {
    for (const tail of ['GROUP BY', 'GROUP BY matnr HAVING', 'ORDER BY']) {
      const fields = schemaOnly(`SELECT matnr FROM mara ${tail} §`);
      assert.deepEqual(
        fields?.map((o) => o.label),
        ['MATNR', 'MTART', 'MEINS'],
        tail,
      );
    }
    for (const tail of [
      'APPENDING TABLE',
      'FOR ALL ENTRIES IN',
      'INTO TABLE',
      'UP TO',
      'PACKAGE SIZE',
      'CONNECTION',
      'USING CLIENT',
    ]) {
      assert.equal(schemaOnly(`SELECT matnr FROM mara WHERE matnr = @id ${tail} §`), null, tail);
    }
  });

  it('infers projected rows only for a wildcard from a single table', () => {
    for (const query of [
      'SELECT DISTINCT * FROM mara INTO TABLE @DATA(rows)',
      'SELECT FROM mara FIELDS * INTO TABLE @DATA(rows)',
      'SELECT FROM mara FIELDS * WHERE matnr = @id INTO TABLE @DATA(rows)',
      'SELECT FROM mara FIELDS * ORDER BY PRIMARY KEY INTO TABLE @DATA(rows)',
    ]) {
      assert.deepEqual(
        schemaOnly(`${query}.\nWRITE rows[ 1 ]-§.`)?.map((o) => o.label),
        ['MATNR', 'MTART', 'MEINS'],
        query,
      );
    }
    for (const query of [
      'SELECT * FROM mara INNER JOIN makt ON mara~matnr = makt~matnr',
      'SELECT matnr * 2 AS x FROM mara',
    ]) {
      assert.equal(schemaOnly(`${query} INTO TABLE @DATA(rows).\nWRITE rows[ 1 ]-§.`), null, query);
    }
  });

  it('stops offering columns in row limits, buffer options and database hints', () => {
    assert.deepEqual(
      schemaOnly('SELECT matnr FROM mara ORDER BY §')?.map((option) => option.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    for (const tail of [
      'ORDER BY matnr OFFSET',
      'WHERE a = 1 BYPASSING',
      'WHERE a = 1 %_HINTS',
      'ORDER BY PRIMARY KEY UP TO',
      'ORDER BY PRIMARY KEY OFFSET',
      'ORDER BY PRIMARY KEY BYPASSING',
    ]) {
      assert.equal(schemaOnly(`SELECT matnr FROM mara ${tail} §`), null, tail);
    }
  });

  it('completes columns and tables in the middle of a statement', () => {
    for (const source of [
      'SELECT matnr, § FROM mara.',
      'SELECT meins + § FROM mara.',
      'SELECT CASE WHEN § FROM mara.',
      'SELECT coalesce( § FROM mara.',
      'SELECT MAX( § ) FROM mara.',
      'SELECT m~§* FROM mara AS m.',
      'SELECT * FROM mara WHERE ( § = 1 ) INTO TABLE @lt.',
      'SELECT §(lv_columns) FROM mara.',
      'SELECT matnr AS m § FROM mara.',
      'SELECT * FROM mara WHERE EXISTS ( SELECT * FROM makt WHERE spras = 1 ) § INTO TABLE lt.',
      'SELECT mara~§',
      'DELETE FROM mara WHERE §.',
      'DELETE FROM mara WHERE matnr = 1 AND §.',
      'UPDATE mara SET §',
      'UPDATE mara SET mtart = @lv WHERE §.',
      'UPDATE mara CLIENT SPECIFIED SET §.',
      'SELECT matnr update §mtart FROM mara INTO TABLE lt.',
    ]) {
      assert.deepEqual(offered(source), ['MATNR', 'MTART', 'MEINS'], source);
    }
    assert.deepEqual(offered('UPDATE mara SET mtart = 1\nSELECT § FROM makt.'), [
      'MATNR',
      'SPRAS',
      'MAKTX',
    ]);
    for (const source of [
      'DELETE FROM § WHERE matnr = 1.',
      'UPDATE §',
      'UPDATE § SET mtart = @lv.',
      'UPDATE mara SET mtart = 1\nSELECT * FROM §',
      'SELECT * FROM ( § ) INTO TABLE lt.',
      'SELECT * FROM ( mara AS m INNER JOIN § ON a = b ) INTO TABLE lt.',
      'SELECT * FROM ( mara AS m INNER JOIN §',
      'SELECT * FROM " a comment\n  §',
      'SELECT * FROM ##NEEDED §',
      String.raw`SELECT * FROM zv§\_text INTO TABLE lt.`,
    ]) {
      assert.deepEqual(offered(source), ['MARA', 'MAKT'], source);
    }
    for (const source of [
      'SELECT §',
      'SELECT * FROM mara AS m INNER JOIN (lv_tab) ON makt~§',
      'SELECT (§) FROM mara.',
      'SELECT * FROM (§).',
      'SELECT * FROM ( mara AS m ) § INTO TABLE lt.',
      'SELECT * FROM mara UNION § SELECT * FROM makt.',
      'SELECT * FROM mara WHERE matnr = @lv § INTO TABLE @lt.',
      'SELECT CAST( matnr AS § ) FROM mara.',
      'SELECT * FROM mara AS § INTO TABLE lt.',
      'SELECT * FROM mara WHERE matnr LIKE § INTO TABLE lt.',
      String.raw`SELECT * FROM zview\§ INTO TABLE lt.`,
      'UPDATE mara FROM §.',
      'UPDATE mara FROM TABLE §.',
    ]) {
      assert.equal(offered(source), undefined, source);
    }
  });

  it('suppresses unqualified DDIC fields in non-field SQL clauses and host expressions', () => {
    // Non-field clauses and host expressions suppress unqualified DDIC fields.
    assert.equal(schemaOnly('SELECT * FROM mara INTO §.'), null);
    assert.equal(schemaOnly('SELECT * FROM mara UP TO § ROWS.'), null);
    assert.equal(schemaOnly('SELECT * FROM mara PACKAGE SIZE §.'), null);
    assert.equal(schemaOnly('SELECT * FROM mara CONNECTION §.'), null);
    assert.equal(schemaOnly('SELECT * FROM mara FOR ALL ENTRIES IN §.'), null);
    assert.equal(schemaOnly('SELECT * FROM mara WHERE matnr = @( § ).'), null);

    // Comments between SQL keywords preserve single-source field completion.
    assert.deepEqual(
      schemaOnly('SELECT * FROM mara\n  " filter\n  WHERE §.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
  });

  it('normalizes schema entries defensively and respects local class shadowing and explicit flag', () => {
    const customSchema: AbapSchema = {
      tables: {
        MARA: [
          'MATNR',
          { label: 'MTART', type: 'constant', detail: 'Type' },
          { label: '' },
          null as unknown as string,
        ],
      },
      types: [
        'mara', // duplicate of table name (case-insensitive)
        { label: 'ZCUSTOM', type: 'interface' },
        { label: 'ZPLAIN' },
      ],
    };

    const maraFields = schemaOnly('DATA ls TYPE mara.\nWRITE ls-§.', customSchema);
    assert.deepEqual(
      maraFields?.map((o) => [o.label, o.type]),
      [
        ['MATNR', 'property'],
        ['MTART', 'constant'],
      ],
    );

    const typeOpts = schemaOnly('DATA lv TYPE §.', customSchema);
    assert.deepEqual(
      typeOpts?.map((o) => [o.label, o.type]),
      [
        ['MARA', 'type'],
        ['ZCUSTOM', 'interface'],
        ['ZPLAIN', 'type'],
      ],
    );

    // Local CLASS with same name as DDIC table shadows DDIC table fields on ->.
    assert.equal(
      schemaOnly('CLASS mara DEFINITION.\nENDCLASS.\nDATA lr TYPE REF TO mara.\nWRITE lr->§.'),
      null,
    );

    // UNION branches keep their own SQL aliases without overwriting earlier branches.
    const unionDoc =
      'SELECT m~matnr FROM mara AS m\nUNION SELECT m~maktx FROM makt AS m\nINTO TABLE @DATA(r).';
    assert.deepEqual(
      schemaOnly(unionDoc.replace('m~matnr', 'm~ma§tnr'))?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(unionDoc.replace('m~maktx', 'm~ma§ktx'))?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );

    // Statement boundary period stops both direct and comment-separated fallback SELECT scopes.
    assert.equal(schemaOnly('SELECT SINGLE matnr FROM mara INTO @lv WHERE matnr = @id.§'), null);
    assert.equal(schemaOnly('SELECT SINGLE matnr FROM mara INTO @lv WHERE matnr = @id.\n§'), null);
    assert.equal(schemaOnly('SELECT SINGLE matnr FROM mara INTO lv WHERE matnr = id.\n§'), null);
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara INTO @lv WHERE matnr = @id.\n" note\n§'),
      null,
    );
    assert.equal(schemaOnly('SELECT * FROM mara INTO CORRESPONDING FIELDS OF §'), null);
    // Terminated SelectBlock BlockHeader and WITH LIKE predicate do not leak DDIC completions.
    assert.equal(schemaOnly('SELECT * FROM mara INTO @lv WHERE matnr = @id.§'), null);
    assert.equal(
      schemaOnly('WITH +cte AS ( SELECT * FROM mara ) SELECT * FROM mara WHERE matnr LIKE §'),
      null,
    );
    // Main query of a WITH statement resolves its own table aliases.
    assert.deepEqual(
      schemaOnly(
        'WITH +t AS ( SELECT matnr FROM makt ) SELECT FROM +t AS t INNER JOIN mara AS m ON t~matnr = m~matnr FIELDS m~ma§ INTO TABLE @lt.',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );

    // Host table indexes, @itab FROM/JOIN, OPEN CURSOR LIKE, USING CLIENT, and mutated schema re-registration.
    assert.equal(
      schemaOnly('SELECT * FROM mara WHERE matnr = @<tab>[ § ]-matnr INTO TABLE @out.'),
      null,
    );
    assert.equal(schemaOnly('SELECT * FROM @m§'), null);
    assert.equal(schemaOnly('SELECT * FROM mara INNER JOIN @m§'), null);
    assert.equal(schemaOnly('OPEN CURSOR @cur FOR SELECT * FROM mara WHERE matnr LIKE §'), null);
    assert.deepEqual(
      schemaOnly('OPEN CURSOR @cur FOR SELECT a~ma§tnr FROM mara AS a.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly('SELECT SINGLE FOR UPDATE ma§ FROM mara INTO @x.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.equal(
      schemaOnly('SELECT * FROM mara WHERE matnr = @x AND (§cond_text) INTO TABLE @y.'),
      null,
    );
    assert.equal(schemaOnly('SELECT matnr FROM mara WHERE matnr = 1 USING CLIENT §'), null);

    const mutableTables: Record<string, string[]> = { MARA: ['MATNR'] };
    const mutable: AbapSchema = { tables: mutableTables };
    assert.deepEqual(
      schemaOnly('DATA ls TYPE mara.\nWRITE ls-§.', mutable)?.map((o) => o.label),
      ['MATNR'],
    );
    mutableTables.MARA = ['MATNR', 'MEINS'];
    assert.deepEqual(
      schemaOnly('DATA ls TYPE mara.\nWRITE ls-§.', mutable)?.map((o) => o.label),
      ['MATNR', 'MEINS'],
    );

    // Direct abapSchemaCompletionSource call inside mounted abapWithSql AMDP body returns null.
    const amdpDoc = [
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '  SELECT * FROM ',
      'ENDMETHOD.',
    ].join('\n');
    const mixedState = parsed(amdpDoc, abapWithSql(sql({ dialect: PLSQL }), { schema: SCHEMA }));
    const src = abapSchemaCompletionSource(SCHEMA);
    for (const amdpPos of [amdpDoc.indexOf('FROM ') + 5, amdpDoc.indexOf('ENDMETHOD')])
      assert.equal(src(new CompletionContext(mixedState, amdpPos, true)), null);

    // Native SQL comments suppress ABAP keyword completions.
    assert.deepEqual(complete('EXEC SQL.\n  -- sel§\nENDEXEC.'), []);
  });

  it('traverses parenthesized join sources while keeping subqueries isolated', () => {
    const parenJoin = [
      'SELECT mtart, t~§',
      '  FROM mara AS m',
      '  INNER JOIN ( makt AS t INNER JOIN makt AS u ON t~matnr = u~matnr )',
      '    ON m~matnr = t~matnr',
      '  INTO TABLE @DATA(result).',
    ].join('\n');
    assert.deepEqual(
      schemaOnly(parenJoin)?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.equal(
      schemaOnly(
        [
          'SELECT m§',
          '  FROM mara AS m',
          '  INNER JOIN ( makt AS t INNER JOIN makt AS u ON t~matnr = u~matnr )',
          '    ON m~matnr = t~matnr',
          '  INTO TABLE @DATA(result).',
        ].join('\n'),
      ),
      null,
    );
    // Dynamic FROM (var) whose name collides with a schema table must not suggest static fields.
    assert.equal(
      schemaOnly("DATA mara TYPE string VALUE 'MAKT'.\nSELECT § FROM (mara) INTO TABLE @lt."),
      null,
    );
    assert.equal(
      schemaOnly(
        "DATA mara TYPE string VALUE 'MAKT'.\nSELECT FROM (mara) FIELDS mara~m§ INTO TABLE @lt.",
      ),
      null,
    );
    assert.deepEqual(
      schemaOnly(
        'DATA lv_tab TYPE string.\nSELECT FROM (lv_tab) INNER JOIN makt AS m FIELDS m~§ INTO TABLE @lt.',
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
  });

  it('resolves aliases immediately after an incomplete tilde selector before FROM', () => {
    assert.deepEqual(
      schemaOnly('SELECT m~§ FROM makt AS m INTO TABLE @lt.')?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.deepEqual(
      schemaOnly('SELECT mara~§ FROM makt AS mara INTO TABLE @lt.')?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT t~§ FROM ( makt AS t INNER JOIN mara AS m ON t~matnr = m~matnr ) INTO TABLE @lt.',
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
  });

  it('handles inner aliased tables, mixed dynamic joins, dynamic aliases, and parameterized CDS views', () => {
    // Inner aliased table (`mara AS b`) does not shadow outer alias `makt AS mara`.
    assert.deepEqual(
      schemaOnly(
        [
          'SELECT * FROM makt AS mara',
          '  WHERE EXISTS ( SELECT * FROM mara AS b WHERE b~matnr = mara~m§ )',
          '  INTO TABLE @lt.',
        ].join('\n'),
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    // Mixed dynamic + static join suppresses unqualified single-table field completion.
    assert.equal(
      schemaOnly('SELECT FROM (lv_tab) CROSS JOIN makt AS m FIELDS ma§ INTO TABLE @lt.'),
      null,
    );
    // Inner dynamic alias (`(lv_tab) AS m`) shadows outer alias `makt AS m`.
    assert.equal(
      schemaOnly(
        [
          'SELECT * FROM makt AS m',
          '  WHERE EXISTS ( SELECT * FROM (lv_tab) AS m WHERE m~m§ = @x )',
          '  INTO TABLE @lt.',
        ].join('\n'),
      ),
      null,
    );
    // Parameterized CDS view preserves its AS alias.
    const cdsSchema: AbapSchema = {
      tables: {
        MARA: ['MATNR', 'MTART', 'MEINS'],
        ZI_TEXT: ['TEXT_ID', 'DESCRIPTION'],
      },
    };
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM zi_text( p_lang = @sy-langu ) AS mara FIELDS mara~§ INTO TABLE @lt.',
        cdsSchema,
      )?.map((o) => o.label),
      ['TEXT_ID', 'DESCRIPTION'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM zi_text( p_lang = @sy-langu ) AS t FIELDS t~§ INTO TABLE @lt.',
        cdsSchema,
      )?.map((o) => o.label),
      ['TEXT_ID', 'DESCRIPTION'],
    );
  });

  it('handles CTE sources, host table chains, and keyword-tokenized aliases', () => {
    // CTE source `+t AS mara` does not fall back to static MARA or single-table completion.
    assert.equal(
      schemaOnly(
        'WITH +t AS ( SELECT * FROM makt )\nSELECT FROM +t AS mara FIELDS mara~§ INTO TABLE @DATA(lt).',
      ),
      null,
    );
    assert.equal(
      schemaOnly(
        'WITH +t AS ( SELECT * FROM makt )\nSELECT FROM +t INNER JOIN mara AS m FIELDS ma§ INTO TABLE @DATA(lt).',
      ),
      null,
    );
    // Structured host table `@ls-rows AS mara` does not leak static MARA or outer alias fields.
    assert.equal(
      schemaOnly('SELECT FROM @ls-rows AS mara FIELDS mara~§ INTO TABLE @DATA(lt).'),
      null,
    );
    assert.equal(
      schemaOnly(
        [
          'SELECT * FROM makt AS m',
          '  WHERE EXISTS ( SELECT * FROM @ls-rows AS m WHERE m~m§ = @x )',
          '  INTO TABLE @lt.',
        ].join('\n'),
      ),
      null,
    );
    // Keyword-tokenized aliases (`AS text`) resolve for both ordinary and parameterized sources.
    const cdsSchema: AbapSchema = {
      tables: {
        MAKT: ['MATNR', 'SPRAS', 'MAKTX'],
        ZI_TEXT: ['TEXT_ID', 'DESCRIPTION'],
      },
    };
    assert.deepEqual(
      schemaOnly('SELECT FROM makt AS text FIELDS text~§ INTO TABLE @DATA(lt).', cdsSchema)?.map(
        (o) => o.label,
      ),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM zi_text( p_lang = @sy-langu ) AS text FIELDS text~§ INTO TABLE @DATA(lt).',
        cdsSchema,
      )?.map((o) => o.label),
      ['TEXT_ID', 'DESCRIPTION'],
    );
    // `AS text` and `AS case` preserve subsequent SQL clause keywords (`FIELDS`, bare `JOIN`).
    assert.deepEqual(
      schemaOnly('SELECT FROM makt AS text FIELDS ma§ INTO TABLE @lt.')?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM makt AS text JOIN mara AS m ON m~matnr = text~matnr FIELDS m~ma§ INTO TABLE @lt.',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.equal(
      schemaOnly(
        'SELECT FROM makt AS text JOIN mara AS m ON m~matnr = text~matnr FIELDS ma§ INTO TABLE @lt.',
      ),
      null,
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM makt AS case JOIN mara AS m ON m~matnr = case~matnr FIELDS m~ma§ INTO TABLE @lt.',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.equal(
      schemaOnly(
        'SELECT FROM makt AS case JOIN mara AS m ON m~matnr = case~matnr FIELDS ma§ INTO TABLE @lt.',
      ),
      null,
    );
    assert.deepEqual(
      schemaOnly('SELECT FROM mara AS like FIELDS ma§ INTO TABLE @lt.')?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM mara AS in JOIN makt AS m ON m~matnr = in~matnr FIELDS m~ma§ INTO TABLE @lt.',
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.deepEqual(
      schemaOnly(
        "SELECT CASE WHEN matnr = 'A' THEN 1 ELSE 0 END AS like FROM mara WHERE ma§tnr = @x INTO TABLE @lt.",
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Main-query aliases do not leak into CTE definitions, while correlated subqueries inside CTEs still see CTE aliases.
    assert.equal(
      schemaOnly(
        [
          'WITH +t AS ( SELECT m~ma§ FROM mara AS a )',
          '  SELECT FROM makt AS m JOIN +t AS t ON m~matnr = t~matnr FIELDS m~matnr INTO TABLE @lt.',
        ].join('\n'),
      ),
      null,
    );
  });

  it('isolates CTE definitions, host expressions, and selector-attached comparison aliases', () => {
    assert.deepEqual(
      schemaOnly(
        [
          'WITH +t AS ( SELECT * FROM mara AS a WHERE EXISTS ( SELECT * FROM makt WHERE a~ma§ = matnr ) )',
          '  SELECT FROM +t FIELDS * INTO TABLE @lt.',
        ].join('\n'),
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Keyword-named CTEs and parenthesized UNION CTEs still isolate main-query aliases.
    assert.equal(
      schemaOnly(
        [
          'WITH +data AS ( SELECT m~ma§ FROM mara AS a )',
          '  SELECT FROM makt AS m JOIN +data AS t ON m~matnr = t~matnr FIELDS m~matnr INTO TABLE @lt.',
        ].join('\n'),
      ),
      null,
    );
    assert.equal(
      schemaOnly(
        [
          'WITH +t AS ( ( SELECT m~ma§ FROM mara AS a ) UNION ALL SELECT matnr FROM makt )',
          '  SELECT FROM makt AS m JOIN +t AS t ON m~matnr = t~matnr FIELDS m~matnr INTO TABLE @lt.',
        ].join('\n'),
      ),
      null,
    );
    // SQL aliases do not leak into ABAP host expressions or host table-index brackets.
    assert.equal(
      schemaOnly('SELECT matnr FROM mara AS m WHERE matnr = @( m~ma§ ) INTO TABLE @lt.'),
      null,
    );
    assert.equal(
      schemaOnly(
        'SELECT matnr FROM mara AS m WHERE matnr = @rows[ key = m~ma§ ]-matnr INTO TABLE @lt.',
      ),
      null,
    );
    // Selector-attached comparison-word alias (`in~matnr`) keeps `FIELDS` as Keyword.
    assert.deepEqual(
      schemaOnly('SELECT FROM mara AS in FIELDS in~matnr, ma§tnr INTO TABLE @lt.')?.map(
        (o) => o.label,
      ),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Second UNION branch inside a CTE with a parenthesized first branch resolves its local alias.
    assert.deepEqual(
      schemaOnly(
        [
          'WITH +t AS ( ( SELECT matnr FROM makt ) UNION ALL SELECT a~ma§tnr FROM mara AS a )',
          '  SELECT FROM +t FIELDS matnr INTO TABLE @lt.',
        ].join('\n'),
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        [
          'WITH +t AS ( ( SELECT matnr FROM makt ) UNION ALL SELECT makt~ma§tnr FROM mara AS makt )',
          '  SELECT FROM +t FIELDS matnr INTO TABLE @lt.',
        ].join('\n'),
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Explicit table-body selectors `@rows[] AS m` and `@ls-rows[] AS m` shadow outer aliases.
    assert.equal(
      schemaOnly(
        [
          'SELECT * FROM makt AS m',
          '  WHERE EXISTS ( SELECT * FROM @rows[] AS m WHERE m~ma§ = @x )',
          '  INTO TABLE @lt.',
        ].join('\n'),
      ),
      null,
    );
    assert.equal(
      schemaOnly(
        [
          'SELECT * FROM makt AS m',
          '  WHERE EXISTS ( SELECT * FROM @ls-rows[] AS m WHERE m~ma§ = @x )',
          '  INTO TABLE @lt.',
        ].join('\n'),
      ),
      null,
    );
    // Parenthesized predicate starting with a scalar subquery keeps the outer SELECT scope.
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM mara FIELDS matnr WHERE ( ( SELECT SINGLE matnr FROM makt ) = ma§ ) INTO TABLE @lt.',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Explicit SQL table source is not suppressed by a same-named document interface.
    assert.deepEqual(
      schemaOnly(
        'INTERFACE mara.\nENDINTERFACE.\nSELECT FROM mara FIELDS mara~ma§tnr INTO TABLE @lt.',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    // Escaped host chains and INTO targets do not leak DDIC table fields.
    assert.equal(
      schemaOnly('INTERFACE mara.\nENDINTERFACE.\nSELECT SINGLE matnr FROM mara INTO @mara~§attr.'),
      null,
    );
    assert.equal(
      schemaOnly('INTERFACE mara.\nENDINTERFACE.\nSELECT SINGLE matnr FROM mara INTO mara~§attr.'),
      null,
    );
    // Qualified completion inside a parenthesized join's ON clause still resolves its alias.
    assert.deepEqual(
      schemaOnly(
        'SELECT SINGLE a~matnr FROM ( mara AS a INNER JOIN makt AS b ON a~matnr = b~ma§tnr ) INTO @lv.',
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    // Fallback DDIC tilde completion does not leak inside ABAP host expressions or host table indexes.
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM makt WHERE matnr = @( mara~ma§tnr ) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly(
        'SELECT SINGLE matnr FROM makt WHERE matnr = @lt[ key = mara~ma§tnr ]-matnr INTO @lv.',
      ),
      null,
    );
    // Escaped host-variable substring offset and length operands do not leak DDIC fields.
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+ma§(lv_len) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+lv_off(ma§) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+ls_pos-off(ma§) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+<off>(ma§) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+§ INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+!lv_off(ma§) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly(
        'SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+/abc/cl_pos=>off(ma§) INTO @lv.',
      ),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+mara~ma§(lv_len) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+<ma§ INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+<§ INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @<fs>+<ma§ INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @<fs>+<§ INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lt[ 1 ]+<ma§ INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+/§ INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+!§ INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @!lv+ma§(len) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+<§>(2) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @<fs>+<§>(2) INTO @lv.'),
      null,
    );
    assert.equal(
      schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @lt[ 1 ]+<§>(2) INTO @lv.'),
      null,
    );
    assert.equal(schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @!ma§ INTO @lv.'), null);
    assert.equal(schemaOnly('SELECT SINGLE matnr FROM mara WHERE matnr = @!§ INTO @lv.'), null);
  });

  it('keeps FROM clause intact after keyword-named comma projection columns', () => {
    assert.deepEqual(
      schemaOnly('SELECT m~ma§tnr, table FROM mara AS m INTO @DATA(row).\nENDSELECT.')?.map(
        (o) => o.label,
      ),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT: FROM mara AS a FIELDS a~matnr INTO TABLE @DATA(it1), FROM makt AS b FIELDS b~§ INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT: FROM mara AS m FIELDS m~§matnr INTO TABLE @DATA(it1), FROM makt AS m FIELDS m~maktx INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT: FROM mara AS m FIELDS m~matnr INTO TABLE @DATA(it1), FROM makt AS m FIELDS m~§maktx INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
    assert.deepEqual(
      schemaOnly('SELECT FROM mara AS m FIELDS: m~matnr INTO @lv1, m~§ INTO @lv2.')?.map(
        (o) => o.label,
      ),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM: mara AS m FIELDS m~§matnr INTO TABLE @DATA(it1), makt AS m FIELDS m~maktx INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM: mara AS m FIELDS m~matnr INTO TABLE @DATA(it1), makt AS m FIELDS m~§maktx INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
  });

  it('carries pending FROM/AS prefixes without leaking projection or host AS: aliases', () => {
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM mara AS: m FIELDS m~§matnr INTO TABLE @DATA(it1), n FIELDS n~matnr INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM mara AS: m FIELDS m~matnr INTO TABLE @DATA(it1), n FIELDS n~§matnr INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM mara AS m FIELDS m~matnr AS: m WHERE m~§mtart = @x INTO TABLE @DATA(it1), n INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.equal(
      schemaOnly(
        'SELECT FROM @ls-mara AS: m FIELDS m~§foo INTO TABLE @DATA(it1), n FIELDS n~foo INTO TABLE @DATA(it2).',
      ),
      null,
    );
    assert.deepEqual(
      schemaOnly(
        "SELECT matnr AS: mara FROM mara WHERE mara~§matnr = '1', x FROM mara WHERE mara~matnr = '2'.",
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        "SELECT makt AS: mara FROM mara WHERE mara~§matnr = '1', x FROM mara WHERE mara~matnr = '2'.",
      )?.map((o) => o.label),
      ['MATNR', 'MTART', 'MEINS'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT mara~§ FROM: makt AS mara INTO TABLE @DATA(it1), makt AS mara INTO TABLE @DATA(it2).',
      )?.map((o) => o.label),
      ['MATNR', 'SPRAS', 'MAKTX'],
    );
  });

  it('resolves keyword-named chained FROM: sources', () => {
    assert.deepEqual(
      schemaOnly(
        'SELECT mara~§ FROM: table AS mara INTO TABLE @DATA(it1), table AS mara INTO TABLE @DATA(it2).',
        { tables: { MARA: ['MATNR', 'MTART'], TABLE: ['MATNR', 'SPECIAL'] } },
      )?.map((o) => o.label),
      ['MATNR', 'SPECIAL'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT mara~§ FROM: group AS mara INTO TABLE @DATA(it1), group AS mara INTO TABLE @DATA(it2).',
        { tables: { MARA: ['WRONG'], GROUP: ['SPECIAL'] } },
      )?.map((o) => o.label),
      ['SPECIAL'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT mara~§ FROM: where AS mara INTO TABLE @DATA(it1), where AS mara INTO TABLE @DATA(it2).',
        { tables: { MARA: ['WRONG'], WHERE: ['SPECIAL'] } },
      )?.map((o) => o.label),
      ['SPECIAL'],
    );
    assert.deepEqual(
      schemaOnly(
        'SELECT FROM: union AS mara FIELDS mara~§ INTO TABLE @DATA(it1), union AS mara FIELDS mara~special INTO TABLE @DATA(it2).',
        { tables: { MARA: ['WRONG'], UNION: ['SPECIAL'] } },
      )?.map((o) => o.label),
      ['SPECIAL'],
    );
    assert.equal(schemaOnly('SELECT § FROM \n UNION SELECT b FROM mara.'), null);
  });

  it('completes inside deeply nested parentheses in linear time', () => {
    const depth = 1500;
    const text = `IF ${'( '.repeat(depth)}abc = 1${' )'.repeat(depth)}. ENDIF.`;
    const state = parsed(text);
    const pos = text.indexOf('abc') + 3;
    const src = abapSchemaCompletionSource(SCHEMA);
    const t0 = performance.now();
    const res = src(new CompletionContext(state, pos, true));
    const elapsed = performance.now() - t0;
    assert.equal(res, null);
    assert.ok(elapsed < 250, `expected linear completion (<250ms), got ${elapsed.toFixed(1)}ms`);
  });
});

it('offers dictionary types through table, range, line and reference modifiers', () => {
  for (const clause of ['SORTED TABLE OF', 'HASHED TABLE OF', 'LINE OF', 'RANGE OF', 'REF TO']) {
    const source = `DATA item TYPE ${clause} ma§.`;
    const result = schemaResult(source);
    assert.deepEqual(
      result?.options.map((o) => o.label),
      ['MARA', 'MAKT', 'MATNR', 'WERKS_D'],
      source,
    );
    assert.equal(result?.from, source.indexOf('ma§'), source);
  }
  assert.equal(schemaOnly('DATA item TYPE i VALUE ma§.'), null);
});

it('replaces only the typed prefix when accepting a schema suggestion', () => {
  for (const [marked, expected, label, type] of [
    ['SELECT * FROM ma§', 'SELECT * FROM MARA', 'MARA', 'type'],
    ['SELECT a~mt§ FROM mara AS a', 'SELECT a~MTART FROM mara AS a', 'MTART', 'property'],
    ['DATA x TYPE mara-mt§.', 'DATA x TYPE mara-MTART.', 'MTART', 'property'],
    [
      'DATA line TYPE mara. WRITE line-mt§.',
      'DATA line TYPE mara. WRITE line-MTART.',
      'MTART',
      'property',
    ],
    [
      'DATA row TYPE mara. WRITE row-mt§.',
      'DATA row TYPE mara. WRITE row-MTART.',
      'MTART',
      'property',
    ],
  ] as const) {
    const result = schemaResult(marked);
    assert.ok(result, marked);
    const option = result.options.find((o) => o.label === label);
    assert.equal(option?.type, type, marked);
    assert.equal(
      marked.slice(0, result.from) + label + marked.slice(marked.indexOf('§') + 1),
      expected,
      marked,
    );
  }
});

it('isolates a set query from the following chained SELECT', () => {
  const schema = { tables: { ...SCHEMA.tables, MARC: ['MATNR', 'WERKS'] } };
  for (const op of ['UNION', 'INTERSECT', 'EXCEPT']) {
    const prefix = `SELECT: matnr FROM mara AS m ${op} SELECT matnr FROM makt AS k INTO TABLE @lt1, `;
    assert.equal(
      schemaOnly(`${prefix}matnr FROM marc WHERE k~§ = 1 INTO TABLE @lt2.`, schema),
      null,
      op,
    );
    assert.deepEqual(
      schemaOnly(`${prefix}matnr FROM marc WHERE § INTO TABLE @lt2.`, schema)?.map((o) => o.label),
      ['MATNR', 'WERKS'],
      op,
    );
  }
});

it('restores a chained FIELDS prefix after a set query', () => {
  const doc =
    'SELECT FROM mara AS m FIELDS: m~matnr UNION SELECT FROM makt AS k FIELDS k~matnr INTO TABLE @lt1, m~§mtart INTO TABLE @lt2.';
  assert.deepEqual(
    schemaOnly(doc)?.map((o) => o.label),
    ['MATNR', 'MTART', 'MEINS'],
  );
});

it('refreshes schema completions at selector and statement boundaries', () => {
  const plain = schemaResult('SELECT matnr FROM ma§');
  const member = schemaResult('SELECT m~ma§ FROM mara AS m.');
  assert.ok(plain?.validFor instanceof RegExp);
  assert.ok(member?.validFor instanceof RegExp);
  for (const text of ['', 'matnr', 'M_2', '/scwm/item', '%key', '$projection']) {
    assert.ok(plain.validFor.test(text), text);
    assert.ok(member.validFor.test(text), text);
  }
  for (const text of ['matnr.', ' matnr', 'a-b', 'matnr,', 'm~matnr']) {
    assert.equal(plain.validFor.test(text), false, text);
    assert.equal(member.validFor.test(text), false, text);
  }
});

it('offers a type-only schema once per name without requiring tables', () => {
  const types = { types: ['Amount', 'amount', 'Quantity'] };
  assert.deepEqual(
    schemaOnly('DATA value TYPE §', types)?.map((o) => o.label),
    ['Amount', 'Quantity'],
  );
});

it('does not offer Open SQL schema names in an opaque native SQL body', () => {
  assert.equal(schemaOnly('EXEC SQL.\nSELECT matnr FROM ma§\nENDEXEC.'), null);
  assert.equal(schemaOnly('EXEC SQL.\nSELECT x FROM t WHERE matnr LIKE §\nENDEXEC.'), null);
});

it('does not offer SQL columns after ~ outside SQL, and resolves length-prefixed DATA declarations', () => {
  assert.equal(schemaOnly('DATA x TYPE i.\nmara~§'), null);
  assert.deepEqual(
    schemaOnly('DATA ls(100) TYPE mara.\nls-§')?.map((o) => o.label),
    ['MATNR', 'MTART', 'MEINS'],
  );
  for (const name of ['fields', 'where', 'values', 'set', 'connection']) {
    const schema = { tables: { [name.toUpperCase()]: ['SOME_COL'], MARA: ['MATNR'] } };
    assert.deepEqual(
      schemaOnly(`SELECT * FROM ${name} INTO TABLE @DATA(lt).\nlt[ 1 ]-§`, schema)?.map(
        (o) => o.label,
      ),
      ['SOME_COL'],
      name,
    );
    assert.deepEqual(
      schemaOnly(
        `SELECT ${name}~s§ FROM ${name} INNER JOIN mara ON ${name}~a = mara~matnr INTO TABLE @DATA(lt).`,
        schema,
      )?.map((o) => o.label),
      ['SOME_COL'],
      `${name} INNER JOIN`,
    );
  }
});
