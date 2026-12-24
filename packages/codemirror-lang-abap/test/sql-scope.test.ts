import assert from 'node:assert/strict';
import { it } from 'node:test';

import { syntaxTree } from '@codemirror/language';

import { scanSqlClauses, sqlSources, type SqlClause } from '../src/sql-context.ts';
import { parsed } from './parsed.ts';

function query(text: string) {
  const state = parsed(text);
  const first = syntaxTree(state).topNode.firstChild;
  const scope = first?.name === 'SelectBlock' ? first.firstChild : first;
  assert.ok(scope);
  return { scope, doc: state.doc };
}

it('switches database, predicate and host operands at SQL clause boundaries', () => {
  for (const [source, role, columns] of [
    ['SELECT §id FROM t.', 'db', true],
    ['SELECT id FROM §t.', 'db', false],
    ['SELECT id FROM t JOIN §u ON t~id = u~id.', 'db', false],
    ['SELECT id FROM t JOIN u ON §t~id = u~id.', 'cond', true],
    ['SELECT id FROM t INTO §wa.', 'abap', false],
    ['SELECT id FROM t APPENDING TABLE §rows.', 'abap', false],
    ['SELECT id FROM t UP TO §n ROWS.', 'abap', false],
    ['SELECT id FROM t ORDER BY id OFFSET §n.', 'abap', false],
    ['SELECT id FROM t WHERE §id = @n.', 'cond', true],
    ['SELECT id FROM t GROUP BY id HAVING §id > 1.', 'cond', true],
    ['SELECT id FROM t INTO TABLE rows PACKAGE SIZE §n.', 'abap', false],
    ['UPDATE t SET §id = @n.', 'cond', false],
    ['INSERT INTO §t VALUES wa.', 'db', false],
    ['INSERT INTO t VALUES §wa.', 'abap', false],
    ['MODIFY t FROM §wa.', 'abap', false],
    ['DELETE FROM §t WHERE id = @n.', 'db', false],
    ['OPEN CURSOR §cur FOR SELECT id FROM t.', 'abap', false],
    ['OPEN CURSOR cur FOR §SELECT id FROM t.', 'db', false],
  ] as const) {
    const pos = source.indexOf('§');
    const { scope, doc } = query(source.replace('§', ''));
    const operands: SqlClause[] = [];
    const result = scanSqlClauses(scope, doc, pos, (_, kind) => operands.push(kind));
    assert.equal(operands.at(-1), role, source);
    assert.equal(result.columns, columns, source);
  }
});

it('bounds SQL sources at set operators and keeps aliases local to the cursor branch', () => {
  for (const operator of ['UNION', 'INTERSECT', 'EXCEPT']) {
    const source = `SELECT id FROM mara AS m ${operator} SELECT id FROM makt AS k INTO TABLE @rows.`;
    const { scope, doc } = query(source);
    const left = sqlSources(scope, source.indexOf(operator), doc);
    const right = sqlSources(scope, source.lastIndexOf('id'), doc);
    assert.deepEqual(left.summary, { kind: 'single', table: 'mara' });
    assert.deepEqual([...left.aliases], [['m', 'mara']]);
    assert.deepEqual(right.summary, { kind: 'single', table: 'makt' });
    assert.deepEqual([...right.aliases], [['k', 'makt']]);
  }
});

it('keeps joined tables visible without leaking sources from a nested subquery', () => {
  const source =
    'SELECT a~id FROM ( a INNER JOIN b ON a~id = b~id ) WHERE a~id IN ( SELECT id FROM c ) INTO TABLE @rows.';
  const { scope, doc } = query(source);
  const visible = sqlSources(scope, source.indexOf('WHERE'), doc);
  assert.deepEqual(visible.tables, new Set(['a', 'b']));
  assert.equal(visible.summary.kind, 'multiple');
  assert.equal(visible.hasDynamic, false);
});
