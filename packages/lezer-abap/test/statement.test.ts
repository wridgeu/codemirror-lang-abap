import assert from 'node:assert/strict';
import { it } from 'node:test';

import { inSqlCase, statementItems } from '../src/statement.ts';

function stream(text: string) {
  return {
    pos: 0,
    peek(offset: number) {
      const i = this.pos + offset;
      return i < 0 || i >= text.length ? -1 : text.charCodeAt(i);
    },
  };
}

it('restarts a scan cut inside opaque text so CASE there opens no expression', () => {
  for (const opaque of ["'abc case foo'", '`abc case foo`', '|abc case foo|', '"abc case foo\n']) {
    const text = `write ${opaque} x`;
    const input = stream(text);
    input.pos = text.indexOf('case');
    assert.equal(inSqlCase(input), false);
    input.pos = text.length;
    assert.equal(inSqlCase(input), false);
  }
});

it('resumes inside a statement and discards its SQL context at the period', () => {
  const text = 'select x from t. write x';
  const input = stream(text);
  input.pos = text.indexOf('x');
  assert.equal(inSqlCase(input), true);
  input.pos = text.indexOf('from');
  assert.equal(inSqlCase(input), true);
  input.pos = text.length;
  assert.equal(inSqlCase(input), false);
});

it('ends an unfinished query at EOF after a namespaced table', () => {
  const items = statementItems(stream('select abc from /abc/tab'), 0);
  assert.equal(items.truncated, false);
  assert.equal(items.at(-1), '/abc/tab');
});
