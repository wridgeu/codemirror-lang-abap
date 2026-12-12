// Derives from abaplint's statement matchers (@abaplint/core, a dev dependency only) where a block
// word (METHOD, FUNCTION, IF, ...) goes on a statement instead of starting one, and checks that
// the tokenizer's TAKEN_AFTER / TAKEN_BEFORE know each place: otherwise a block word first on a
// line after a line without its period ends that statement (implicit-period recovery). Places in
// brackets and string templates are left out (no statement ends inside them), and CASE / WHEN /
// ELSE in SQL statements, which inSqlCase reads.
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { SQL_STATEMENTS } from '../packages/lezer-abap/src/statement.ts';
import {
  TAKEN_AFTER,
  TAKEN_BEFORE,
  endsStatementBefore,
} from '../packages/lezer-abap/src/tokens.ts';
import { type Place as WordPlace, START, wordPlaces } from './abaplint-grammar.ts';

// Places no word before or after tells, by statement: FUNCTION after an operand in the obsolete
// PRINT-CONTROL; MODULE in dynpro flow logic, where it never opens a block (misplaced).
const KNOWN_GAPS = new Set(['PrintControl function', 'Field module']);

/** A block word in a statement, with the words that can come before and after it. */
interface Place extends WordPlace {
  statement: string;
}

/** The block words of every abaplint statement outside brackets, templates and SQL CASE. */
function blockPlaces(): Place[] {
  return wordPlaces({ brackets: false, operands: false }).flatMap(({ name, first, places }) => {
    const sql = first.some((w) => SQL_STATEMENTS.has(w));
    return places
      .filter(({ word }) => endsStatementBefore(word) && !(sql && SQL_CASE.has(word)))
      .map((place) => Object.assign(place, { statement: name }));
  });
}

// CASE / WHEN / ELSE in an SQL statement: inSqlCase's.
const SQL_CASE = new Set(['case', 'when', 'else']);

/** Whether the tokenizer keeps the block word at `place` in its statement. */
function kept({ word, before, after }: Place) {
  const inside = before.filter((w) => w !== START);
  if (inside.every((w) => TAKEN_AFTER.get(word)?.has(w))) return true;
  const next = TAKEN_BEFORE.get(word);
  return next !== undefined && after.every((w) => w === next);
}

const places = blockPlaces();

it('keeps every block word that goes on an abaplint statement in it', () => {
  const missing = places
    .filter((place) => !kept(place) && !KNOWN_GAPS.has(`${place.statement} ${place.word}`))
    .map((p) => `${p.statement}: ${p.before.join('|')} ${p.word} ${p.after.join('|')}`)
    .toSorted();
  assert.deepEqual(missing, [], 'add the word before or after it to TAKEN_AFTER / TAKEN_BEFORE');
});

it('keeps the known gaps to places abaplint still has', () => {
  const found = new Set(places.map((p) => `${p.statement} ${p.word}`));
  assert.deepEqual(
    [...KNOWN_GAPS].filter((gap) => !found.has(gap)),
    [],
  );
});

it('keeps TAKEN_AFTER / TAKEN_BEFORE to places abaplint still has', () => {
  const pairs = new Set<string>();
  for (const p of places) {
    for (const w of p.before) pairs.add(`${w} ${p.word}`);
    for (const w of p.after) pairs.add(`${p.word} ${w}`);
  }
  const stale = [
    ...[...TAKEN_AFTER].flatMap(([word, words]) => [...words].map((w) => `${w} ${word}`)),
    ...[...TAKEN_BEFORE].map(([word, next]) => `${word} ${next}`),
  ].filter((pair) => !pairs.has(pair));
  assert.deepEqual(stale, []);
});
