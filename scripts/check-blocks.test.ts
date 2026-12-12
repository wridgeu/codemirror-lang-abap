// Derives from abaplint's statement matchers (@abaplint/core, a dev dependency only) where a block
// word (METHOD, FUNCTION, IF, ...) goes on a statement instead of starting one, and checks that
// the tokenizer's TAKEN_AFTER / TAKEN_BEFORE know each place: otherwise a block word first on a
// line after a line without its period ends that statement (implicit-period recovery). Places in
// brackets and string templates are left out (no statement ends inside them), and CASE / WHEN /
// ELSE in SQL statements, which inSqlCase reads.
import assert from 'node:assert/strict';
import { it } from 'node:test';

import abaplint from '@abaplint/core';

import { SQL_STATEMENTS } from '../packages/lezer-abap/src/statement.ts';
import {
  TAKEN_AFTER,
  TAKEN_BEFORE,
  endsStatementBefore,
} from '../packages/lezer-abap/src/tokens.ts';

// Places no word before or after tells, by statement: FUNCTION after an operand in the obsolete
// PRINT-CONTROL; MODULE in dynpro flow logic, where it never opens a block (misplaced).
const KNOWN_GAPS = new Set(['PrintControl function', 'Field module']);

/** abaplint's combinators, as far as this walk reads them (not part of its public API). */
interface Combi {
  list?: Combi[];
  optional?: Combi;
  sta?: Combi;
  plu?: Combi;
  runnable?: Combi;
  s?: string;
  words?: { s: string }[];
  name?: string;
  getRunnable?: () => Combi;
}

interface Sets {
  first: Set<string>;
  last: Set<string>;
  /** It may match no token. */
  empty: boolean;
}

// Marks in the word sets: a statement start and end, a name or literal.
const START = '<start>';
const END = '<end>';
const NAME = '<name>';

const kind = (c: Combi) => c.constructor.name;
// abaplint builds an expression's combinators anew on each getRunnable: one per expression class.
const runnables = new Map<unknown, Combi>();

function children(c: Combi): Combi[] {
  if (c.getRunnable) {
    let runnable = runnables.get(c.constructor);
    if (!runnable) runnables.set(c.constructor, (runnable = c.getRunnable()));
    return [runnable];
  }
  const child = c.optional ?? c.sta ?? c.plu ?? c.runnable;
  return c.list ?? (child ? [child] : []);
}

/** The words of a Word / WordSequence in lower case, hyphenated ones joined (`selection-screen`). */
function wordsOf(c: Combi): string[] {
  if (kind(c) === 'Word') return [c.s!.toLowerCase()];
  if (kind(c) !== 'WordSequence') return [];
  return c
    .words!.map((w) => w.s.toLowerCase())
    .join(' ')
    .replaceAll(' - ', '-')
    .split(' ');
}

/** First and last words of each combinator and whether it may match nothing, to a fixed point. */
function wordSets(nodes: Combi[]) {
  const sets = new Map<Combi, Sets>(
    nodes.map((c) => [c, { first: new Set(), last: new Set(), empty: false }]),
  );
  const at = (c: Combi) => sets.get(c)!;
  for (let changed = true; changed;) {
    changed = false;
    for (const c of nodes) {
      const own = at(c);
      const size = own.first.size + own.last.size;
      const { first, last, empty } = combine(c, at);
      for (const w of first) own.first.add(w);
      for (const w of last) own.last.add(w);
      if (own.first.size + own.last.size !== size || (empty && !own.empty)) changed = true;
      own.empty ||= empty;
    }
  }
  return at;
}

/** The sets of a combinator that matches one token, or null. */
function leafSets(c: Combi) {
  const words = wordsOf(c);
  if (words.length) return { first: [words[0]!], last: [words.at(-1)!], empty: false };
  const k = kind(c);
  if (k === 'Regex') return { first: [NAME], last: [NAME], empty: false };
  if (k === 'Token') return { first: [`(${c.name})`], last: [`(${c.name})`], empty: false };
  return k === 'StopBefore1' ? { first: [], last: [], empty: true } : null;
}

/** One step of wordSets for `c`, from its children's sets so far. */
function combine(c: Combi, at: (c: Combi) => Sets) {
  const leaf = leafSets(c);
  if (leaf) return leaf;
  const k = kind(c);
  const kids = children(c);
  if (k === 'Sequence') {
    const sets = kids.map(at);
    const first = edge(sets, -1, 1, []);
    const last = edge(sets, sets.length, -1, []);
    return { first, last, empty: sets.every((x) => x.empty) };
  }
  return {
    first: kids.flatMap((x) => [...at(x).first]),
    last: kids.flatMap((x) => [...at(x).last]),
    empty: /^(Optional|Star)/u.test(k) || (k !== 'Permutation' && kids.some((x) => at(x).empty)),
  };
}

// Tokens that open and close brackets or a string template: what lies between them is inside.
const OPENS = /^\((W?ParenLeftW?|W?BracketLeftW?|StringTemplateBegin)\)$/u;
const CLOSES = /^\((W?ParenRightW?|W?BracketRightW?|StringTemplateEnd)\)$/u;
const only = (words: Set<string>, pattern: RegExp) =>
  words.size > 0 && [...words].every((w) => pattern.test(w));

/** Words before and after a combinator in one statement, outside brackets. */
interface Around {
  before: Set<string>;
  after: Set<string>;
}

/** The words before and after each combinator of a statement, carried down from the statement. */
function aroundIn(matcher: Combi, at: (c: Combi) => Sets) {
  const around = new Map<Combi, Around>();
  const queue: Combi[] = [];
  const reach = (c: Combi, before: Iterable<string>, after: Iterable<string>) => {
    let own = around.get(c);
    if (!own) around.set(c, (own = { before: new Set(), after: new Set() }));
    const size = own.before.size + own.after.size;
    for (const w of before) own.before.add(w);
    for (const w of after) own.after.add(w);
    if (own.before.size + own.after.size !== size) queue.push(c);
  };
  reach(matcher, [START], [END]);
  while (queue.length) {
    const c = queue.pop()!;
    spread(c, around.get(c)!, at, reach);
  }
  return around;
}

type Reach = (c: Combi, before: Iterable<string>, after: Iterable<string>) => void;

/** Carries the words around `c` down to its children (`reach`), outside brackets. */
function spread(c: Combi, around: Around, at: (c: Combi) => Sets, reach: Reach) {
  const kids = children(c);
  const k = kind(c);
  if (k === 'Sequence') return spreadSequence(kids, around, at, reach);
  const { before, after } = around;
  // A repeated combinator follows itself, a permutation's parts each other.
  const repeats = /^(Star|Plus|Permutation)/u.test(k);
  for (const x of kids) {
    reach(x, before, after);
    if (!repeats) continue;
    for (const y of k === 'Permutation' ? kids.filter((z) => z !== x) : kids) {
      reach(x, at(y).last, at(y).first);
    }
  }
}

/** spread for the parts of a sequence: each between its neighbours, those in brackets left out. */
function spreadSequence(
  kids: Combi[],
  { before, after }: Around,
  at: (c: Combi) => Sets,
  reach: Reach,
) {
  const sets = kids.map(at);
  let depth = 0;
  for (const [j, x] of kids.entries()) {
    if (j > 0 && only(sets[j - 1]!.last, OPENS)) depth++;
    if (only(sets[j]!.first, CLOSES)) depth = Math.max(depth - 1, 0);
    if (depth === 0) reach(x, edge(sets, j, -1, before), edge(sets, j, 1, after));
  }
}

/**
 * The words next to the sibling `j` of `siblings` in direction `step` (-1 before, 1 after): of the
 * siblings up to one that cannot be empty, else also `outside`.
 */
function edge(siblings: Sets[], j: number, step: number, outside: Iterable<string>) {
  const words: string[] = [];
  for (let i = j + step; i >= 0 && i < siblings.length; i += step) {
    const sets = siblings[i]!;
    words.push(...(step < 0 ? sets.last : sets.first));
    if (!sets.empty) return words;
  }
  words.push(...outside);
  return words;
}

/** A block word in a statement, with the words that can come before and after it. */
interface Place {
  statement: string;
  word: string;
  before: string[];
  after: string[];
}

/** The block words of every abaplint statement outside brackets, templates and SQL CASE. */
function blockPlaces() {
  const statements = abaplint.ArtifactsABAP.getStatements().map((s) => ({
    name: s.constructor.name,
    matcher: s.getMatcher() as unknown as Combi,
    sql: s
      .getMatcher()
      .first()
      .some((w) => SQL_STATEMENTS.has(w.toLowerCase())),
  }));
  const nodes = new Set<Combi>();
  const collect = (c: Combi) => {
    if (nodes.has(c)) return;
    nodes.add(c);
    for (const child of children(c)) collect(child);
  };
  for (const { matcher } of statements) collect(matcher);
  const at = wordSets([...nodes]);
  return statements.flatMap(({ name, matcher, sql }) =>
    [...aroundIn(matcher, at)].flatMap(([c, around]) => placesOf(name, wordsOf(c), around, sql)),
  );
}

/** The places of the block words among `words` (one Word or WordSequence) in `statement`. */
function placesOf(statement: string, words: string[], { before, after }: Around, sql: boolean) {
  return words
    .map((word, i) => ({
      statement,
      word,
      before: i === 0 ? [...before] : [words[i - 1]!],
      after: i === words.length - 1 ? [...after] : [words[i + 1]!],
    }))
    .filter(({ word }) => endsStatementBefore(word) && !(sql && SQL_CASE.has(word)));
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
