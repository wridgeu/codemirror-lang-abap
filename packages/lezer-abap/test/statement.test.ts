import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { Input } from '@lezer/common';

import { parser } from '../src/index.ts';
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

it('reads a statement no further than its look-ahead bound, also inside a word', () => {
  const text = `select ${'a'.repeat(100_000)}.`;
  let max = 0;
  const input = {
    peek(i: number) {
      max = Math.max(max, i);
      return i >= text.length ? -1 : text.charCodeAt(i);
    },
  };
  const items = statementItems(input, 7);
  assert.equal(items.truncated, true);
  assert.equal(items[0], 'a'.repeat(32));
  assert.ok(max <= 7 + 4000, `read up to ${max}`);
});

/** The chunks a parse of `n` statements on one line fetches, 64 characters each. */
function lineChunks(n: number) {
  const text = 'APPEND INITIAL LINE TO t. '.repeat(n);
  let calls = 0;
  const input: Input = {
    length: text.length,
    lineChunks: false,
    chunk(from) {
      calls++;
      return text.slice(from, from + 64);
    },
    read: (from, to) => text.slice(from, to),
  };
  parser.parse(input);
  return calls;
}

it('reads a line of statements once, not from the line start for each', () => {
  // Keywords limited to some statements ask for the statement's first word (statementWord).
  // Twice the statements fetch twice the chunks; reading back to the line start fetched four times.
  const ratio = lineChunks(800) / lineChunks(400);
  assert.ok(ratio < 2.5, `${ratio.toFixed(2)}x the chunks`);
});
