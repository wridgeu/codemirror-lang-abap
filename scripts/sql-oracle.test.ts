import assert from 'node:assert/strict';
import { it } from 'node:test';

import abaplint from '@abaplint/core';
import { CompletionContext } from '@codemirror/autocomplete';
import { abapLanguage, abapSchemaCompletionSource } from 'codemirror-lang-abap';
import { parser } from 'lezer-abap';
import { TYPES } from 'lezer-abap/words';

import { declarationOf, nameAt } from '../packages/codemirror-lang-abap/src/references.ts';
import { parsed } from '../packages/codemirror-lang-abap/test/parsed.ts';

function statements(source: string) {
  const obj = new abaplint.Registry()
    .addFile(new abaplint.MemoryFile('ztest.prog.abap', source))
    .parse()
    .getFirstObject() as abaplint.ABAPObject;
  const file = obj.getABAPFiles()[0];
  assert.ok(file);
  return file.getStatements();
}

const complete = abapSchemaCompletionSource({
  tables: { mara: ['matnr', 'mtart'], makt: ['matnr', 'maktx'], marc: ['matnr', 'werks'] },
});

function inspectQuery(query: string, marker = 'matnr =') {
  const doc = `DATA matnr TYPE i.\n${query}`;
  const state = parsed(doc, abapLanguage);
  const column = doc.lastIndexOf(marker);
  const host = doc.lastIndexOf('@matnr');
  assert.ok(column > 0 && host > column, doc);
  const result = complete(new CompletionContext(state, column, true));
  assert.ok(result && !('then' in result), doc);
  const field = nameAt(state, column + 1);
  const variable = nameAt(state, host + 2);
  assert.equal(field, null, doc);
  assert.ok(variable, doc);
  assert.equal(declarationOf(state, variable)?.from, doc.indexOf('matnr'), doc);
  return result.options.map((option) => option.label).toSorted();
}

it('agrees with independently expanded SQL chains on visible fields and host variables', () => {
  for (const operator of ['UNION', 'INTERSECT', 'EXCEPT']) {
    for (const [prefix, left, right, expected] of [
      ['SELECT', 'matnr FROM mara', 'matnr FROM marc', 'werks'],
      ['SELECT matnr FROM', 'mara', 'marc', 'werks'],
      ['SELECT FROM mara AS m FIELDS', 'm~matnr', 'm~matnr', 'mtart'],
      ['SELECT matnr FROM mara AS', 'm', 'k', 'mtart'],
    ] as const) {
      const chain = `${prefix}: ${left} ${operator} SELECT matnr FROM makt AS k INTO TABLE @lt1, ${right} WHERE matnr = @matnr INTO TABLE @lt2.`;
      const expanded = statements(chain);
      assert.deepEqual(
        expanded.map((s) => s.get().constructor.name),
        ['Select', 'Select'],
        chain,
      );
      const last = expanded.at(-1);
      assert.ok(last);
      const columns = inspectQuery(last.concatTokens());
      assert.deepEqual(columns, ['matnr', expected].toSorted(), chain);
      assert.deepEqual(inspectQuery(chain), columns, chain);
      // Check the inherited clause before WHERE can reset it.
      if (prefix === 'SELECT') {
        assert.deepEqual(inspectQuery(last.concatTokens(), right), columns, chain);
        assert.deepEqual(inspectQuery(chain, right), columns, chain);
      }
    }
  }
});

it('matches abaplint on contextual names and keywords at the same source offsets', () => {
  for (const source of [
    'if = 2.',
    'at = 1.',
    'any( ).',
    'all( ).',
    'some( ).',
    'IF x = 1. ENDIF.',
    'SELECT matnr FROM mara WHERE matnr = ANY ( SELECT matnr FROM marc ) INTO TABLE @lt.',
  ]) {
    const tree = parser.parse(source);
    const tokens = statements(source);
    assert.ok(tokens.length);
    for (const statement of tokens) {
      assert.notEqual(statement.get().constructor.name, 'Unknown', source);
    }
    for (const token of tokens.flatMap((s) => s.getTokenNodes())) {
      const word = token.getFirstToken();
      if (!/^[a-z]+$/iu.test(word.getStr())) continue;
      const pos = word.getCol() - 1;
      const node = tree.resolve(pos, 1);
      if (source[pos - 1] === '@') {
        assert.equal(node.name, 'HostVariable');
        assert.equal(node.from, pos - 1);
        assert.equal(node.to, pos + word.getStr().length);
        continue;
      }
      assert.equal(node.from, pos, source);
      assert.equal(node.to, pos + word.getStr().length, source);
      assert.equal(
        node.name === 'Identifier',
        token instanceof abaplint.Nodes.TokenNodeRegex,
        `${source} ${word.getStr()} ${node.name}`,
      );
    }
  }
});

it('distinguishes method calls from constructor types for every built-in type name', () => {
  for (const word of TYPES) {
    const call = `${word}( ).`;
    assert.deepEqual(
      statements(call).map((s) => s.get().constructor.name),
      ['Call'],
      call,
    );
    assert.equal(parser.parse(call).resolve(0, 1).name, 'Identifier', call);
    const constructor = `x = CONV ${word}( y ).`;
    assert.equal(
      parser.parse(constructor).resolve(constructor.indexOf(word), 1).name,
      'TypeName',
      constructor,
    );
  }
});

/** Checks that of `queries` the parser opens a block for those that abaplint reads as loops. */
function checkLoops(queries: readonly string[]) {
  const reference = statements(queries.join('\n'));
  assert.equal(reference.length, queries.length);
  for (const [i, sql] of queries.entries()) {
    const kind = reference[i]!.get().constructor.name;
    assert.ok(kind === 'Select' || kind === 'SelectLoop', `${kind}: ${sql}`);
    const block = kind === 'Select' ? 'Statement' : 'SelectBlock';
    assert.equal(parser.parse(sql).topNode.firstChild?.name, block, sql);
  }
}

it('agrees with abaplint on SELECT loops when the table target resembles a clause', () => {
  for (const name of ['where', 'from', 'order', 'group', 'offset', 'having', 'rows']) {
    checkLoops([
      `SELECT id FROM t INTO TABLE ${name} WHERE id = 1.`,
      `SELECT id FROM t INTO TABLE ${name} WHERE eq = 1.`,
      `SELECT id FROM t INTO TABLE ${name} ORDER BY id.`,
      `SELECT id INTO TABLE ${name} FROM t.`,
      `SELECT id FROM t APPENDING TABLE ${name} WHERE id = 1.`,
      `SELECT id FROM t INTO CORRESPONDING FIELDS OF TABLE ${name} WHERE id = 1.`,
      `SELECT id FROM t INTO TABLE ${name} PACKAGE SIZE 10.`,
      `SELECT COUNT( * ) FROM t INTO TABLE ${name} PACKAGE SIZE 10.`,
    ]);
  }
});

/** Every SELECT with one of each of `parts`, in their order. */
const selects = (...parts: readonly (readonly string[])[]) =>
  parts
    .reduce<string[]>(
      (texts, part) => texts.flatMap((text) => part.map((p) => `${text} ${p}`)),
      ['SELECT'],
    )
    .map((text) => `${text}.`);

it('agrees with abaplint on SELECT loops for all columns, sources, targets and clauses', () => {
  const sources = [
    'FROM t',
    'FROM t AS x INNER JOIN u AS y ON x~a = y~a',
    'FROM HIERARCHY_DESCENDANTS_AGGREGATE( SOURCE t MEASURES SUM( a ) AS b )',
    'FROM HIERARCHY_ANCESTORS_AGGREGATE( SOURCE t MEASURES PRODUCT( a ) AS b, MAX( a ) AS c )',
  ];
  const targets = [
    'INTO s',
    'INTO (a, b)',
    'INTO CORRESPONDING FIELDS OF s',
    'INTO TABLE lt',
    'APPENDING TABLE lt',
    'INTO TABLE lt PACKAGE SIZE 10',
  ];
  const clauses = [
    'WHERE a IN ( SELECT MAX( a ) FROM u )',
    'GROUP BY a HAVING MAX( b ) > 1',
    'HAVING MAX( a ) > 1',
    'ORDER BY package size',
    'ORDER BY a package size DESCENDING',
    'GROUP BY a package size b',
  ];
  for (const columns of [
    '*',
    'package size',
    'a package size b',
    'COUNT( * )',
    'DISTINCT MAX( a )',
    'CAST( SUM( a ) AS INT4 )',
    'SUM( a ) OVER( PARTITION BY b )',
  ]) {
    checkLoops([
      ...selects([columns], targets, sources, clauses),
      ...selects([columns], sources, targets, clauses),
      ...selects([columns], sources, clauses, targets),
    ]);
  }
});
