// Derives from abaplint's statement matchers (@abaplint/core, a dev dependency only) where a block
// word (METHOD, FUNCTION, IF, ...) goes on a statement instead of starting one, and checks that
// the tokenizer's TAKEN_AFTER / TAKEN_BEFORE know each place: otherwise a block word first on a
// line after a line without its period ends that statement (implicit-period recovery). Places in
// brackets and string templates are left out (no statement ends inside them), and CASE / WHEN /
// ELSE in SQL statements, which staysInLine reads.
import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  TAKEN_AFTER,
  TAKEN_BEFORE,
  endsStatementBefore,
} from '../packages/lezer-abap/src/blocks.ts';
import { SQL_STATEMENTS } from '../packages/lezer-abap/src/statement.ts';
import { type Place as WordPlace, START, wordPlaces } from './abaplint-grammar.ts';

// Places no word before or after tells, by statement and block word, with the words before it
// they excuse: FUNCTION after an operand (no keyword) in the obsolete PRINT-CONTROL; MODULE in
// dynpro flow logic after any word, as it never opens a block there (misplaced).
const KNOWN_GAPS: ReadonlyMap<string, (before: string) => boolean> = new Map([
  ['PrintControl function', (w: string) => !/^[a-z]/u.test(w)],
  ['Field module', () => true],
]);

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

// CASE / WHEN / ELSE in an SQL statement: staysInLine's.
const SQL_CASE = new Set(['case', 'when', 'else']);

/**
 * The words before the block word at `place` after which the tokenizer does not keep it in its
 * statement: none when it does, by those words or the word after it.
 */
function untold({ word, before, after }: Place) {
  const next = TAKEN_BEFORE.get(word);
  if (next !== undefined && after.every((w) => w === next)) return [];
  return before.filter((w) => w !== START && !TAKEN_AFTER.get(word)?.has(w));
}

const places = blockPlaces();
const gapOf = (place: Place) => KNOWN_GAPS.get(`${place.statement} ${place.word}`);

it('keeps every block word that goes on an abaplint statement in it', () => {
  const missing = places
    .map((p) => {
      const gap = gapOf(p);
      const words = untold(p).filter((w) => !gap?.(w));
      return words.length
        ? `${p.statement}: ${words.join('|')} ${p.word} ${p.after.join('|')}`
        : '';
    })
    .filter(Boolean)
    .toSorted();
  assert.deepEqual(missing, [], 'add the word before or after it to TAKEN_AFTER / TAKEN_BEFORE');
});

it('keeps the known gaps to places abaplint still has', () => {
  const used = new Set(
    places
      .filter((p) => untold(p).some((w) => gapOf(p)?.(w)))
      .map((p) => `${p.statement} ${p.word}`),
  );
  assert.deepEqual(
    [...KNOWN_GAPS.keys()].filter((gap) => !used.has(gap)),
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
