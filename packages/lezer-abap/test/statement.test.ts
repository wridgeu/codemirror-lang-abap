import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { Input } from '@lezer/common';

import { parser } from '../src/index.ts';
import { readsAsKeyword } from '../src/keywords.ts';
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

/** The furthest offset statementItems reads of `text` from `offset`, and its items. */
function furthestRead(text: string, offset: number) {
  let max = 0;
  const input = {
    peek(i: number) {
      max = Math.max(max, i);
      return i >= text.length ? -1 : text.charCodeAt(i);
    },
  };
  return { items: statementItems(input, offset), max };
}

it('reads a statement no further than its look-ahead bound, also inside a word', () => {
  const { items, max } = furthestRead(`select ${'a'.repeat(100_000)}.`, 7);
  assert.equal(items.truncated, true);
  assert.equal(items[0], 'a'.repeat(32));
  assert.ok(max <= 7 + 4000, `read up to ${max}`);
  // A word crossing the bound is read as far as its item (32 characters), no further.
  const crossing = furthestRead(`${' '.repeat(3999)}${'a'.repeat(1000)}`, 0);
  assert.equal(crossing.items.truncated, true);
  assert.ok(crossing.max <= 3999 + 32, `read up to ${crossing.max}`);
});

/** The chunks a parse of `text` fetches, 64 characters each. */
function lineChunks(text: string) {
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

const statements = (n: number) => lineChunks('APPEND INITIAL LINE TO t. '.repeat(n));
const template = (n: number) =>
  lineChunks(`x = |${'{ COND i( WHEN others = 1 THEN 1 ELSE 0 ) }'.repeat(n)}|.`);

it('reads a line of statements once, not from the line start for each', () => {
  // Keywords limited to some statements ask for the statement's first word (statementWord).
  // Twice the statements fetch twice the chunks; reading back to the line start fetched four times.
  const ratio = statements(800) / statements(400);
  assert.ok(ratio < 2.5, `${ratio.toFixed(2)}x the chunks`);
});

it('reads a template on one line once, not from its `|` for each keyword in it', () => {
  // A read that stops inside the template goes on in it (goOnInTemplate in statement.ts).
  const ratio = template(400) / template(200);
  assert.ok(ratio < 2.5, `${ratio.toFixed(2)}x the chunks`);
});

it('keeps CALL and METHOD on the next line one statement, reading the line before as code', () => {
  const call = 'Program(Statement(Keyword,Keyword,Identifier,"."))';
  const commented = 'Statement(Keyword,LineComment,Keyword,Identifier,".")';
  assert.equal(parser.parse('CALL\nMETHOD foo.').toString(), call);
  // An escaped `|` in a template before CALL, and lines longer than any look-behind bound.
  const cases = {
    'x = |a\\||. CALL "foo\nMETHOD foo.': `Program(Statement(Identifier,Operator,StringTemplate(TemplateEscape),"."),${commented})`,
    [`CALL "${'a'.repeat(600)}\nMETHOD foo.`]: `Program(${commented})`,
    [`CALL\n*${'a'.repeat(600)}\nMETHOD foo.`]: `Program(${commented})`,
    // A `}` or `|` in a pragma argument is no template syntax: the comment after it stays one.
    'x = y ##P[}]. CALL "note\nMETHOD foo.': `Program(Statement(Identifier,Operator,Identifier,Pragma,"."),${commented})`,
    'x = y ##P[}]. CALL "note\r\nMETHOD foo.': `Program(Statement(Identifier,Operator,Identifier,Pragma,"."),${commented})`,
    'x = y ##P[|]. CALL "note\nMETHOD foo.': `Program(Statement(Identifier,Operator,Identifier,Pragma,"."),${commented})`,
    // Pragmas ending the line stand between CALL and METHOD as comments do.
    'CALL ##NEEDED\nMETHOD foo.': 'Program(Statement(Keyword,Pragma,Keyword,Identifier,"."))',
    'CALL ##A[x] ##B\r\n##C\nMETHOD foo.':
      'Program(Statement(Keyword,Pragma,Pragma,Pragma,Keyword,Identifier,"."))',
  };
  for (const [text, tree] of Object.entries(cases))
    assert.equal(parser.parse(text).toString(), tree);
});

it('does not close an AMDP SQLScript body on ENDMETHOD followed by 256 spaces and a quote', () => {
  const text = [
    'CLASS cl IMPLEMENTATION.',
    '  METHOD a BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
    `    ENDMETHOD${' '.repeat(256)}"note"`,
    '  ENDMETHOD.',
    'ENDCLASS.',
  ].join('\n');
  assert.equal(
    parser.parse(text).toString(),
    'Program(ClassBlock(BlockHeader(CLASS,Identifier,Keyword,"."),MethodBlock(BlockHeader(METHOD,Identifier,Keyword,Keyword,Keyword,Keyword,Keyword,Keyword,Keyword,"."),SqlScript,ENDMETHOD,"."),ENDCLASS,"."))',
  );
});

it('classifies keywords, block words, and event words via readsAsKeyword', () => {
  assert.equal(readsAsKeyword('data'), true);
  assert.equal(readsAsKeyword('endif'), true);
  assert.equal(readsAsKeyword('initialization'), true);
  assert.equal(readsAsKeyword('lv_not_a_keyword'), false);
});
