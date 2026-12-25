import type { InputStream } from '@lezer/lr';

import { MINUS, fold, isWord } from './chars.ts';
import { KEYWORD_FOLLOWERS } from './followers.ts';
import { BLOCK_TERMS } from './keywords.ts';
import * as terms from './parser.terms.ts';
import {
  CONSTANTS,
  FUNCTIONS,
  KEYWORDS,
  OPERATOR_WORDS,
  SELF,
  SYSTEM_VARIABLES,
  TYPE_POSITION_TYPES,
  TYPES,
} from './words.ts';

// The word table: what the tokenizer knows about each ABAP word. Words are looked up by a
// case-folded hash that is computed while reading, so a word costs one pass and one Map lookup.

/** Names of the look aheads that decide whether a block word opens its block (CONDITIONS in blocks.ts). */
export type Cond =
  | 'class'
  | 'interface'
  | 'at'
  | 'catch'
  | 'select'
  | 'with'
  | 'on'
  | 'exec'
  | 'of'
  | 'process'
  | 'get'
  | 'section';

const BLOCK_CONDS: Readonly<Record<string, Cond>> = {
  class: 'class',
  interface: 'interface',
  at: 'at',
  catch: 'catch',
  select: 'select',
  with: 'with',
  on: 'on',
  exec: 'exec',
  begin: 'of',
  end: 'of',
};

// Word kinds.
export const KEYWORD = 1;
export const TYPE = 2;
export const WEAK_TYPE = 3;
export const CONSTANT = 4;
export const SELF_KIND = 5;
export const SYSVAR = 6;
export const OPERATOR_WORD = 7;
export const BLOCK = 8;
export const PREFIX_OPERATOR = 9;

/** The words of a whitespace-separated `list`, as a set. */
export const wordSet = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/u));

/** What the tokenizer knows about a word of the table. */
export interface Entry {
  /** The word in lower case, with hyphens. */
  word: string;
  /** KEYWORD, TYPE, ... or 0 for a word with flags only. */
  kind: number;
  /** A built-in function (before `(`). */
  func: boolean;
  /** The block term of a block or event word, else -1. */
  term: number;
  /** The look ahead deciding whether a block word opens its block, or ''. */
  cond: Cond | '';
  /** DATA / FINAL / FIELD-SYMBOL: declares the name in its `( )`. */
  declaration: boolean;
  /** CLASS, METHOD, FORM, ...: the next word is the name it declares or calls. */
  opener: boolean;
  /** A keyword real code also uses as a name, so a list of names may hold it (`BY name`). */
  name: boolean;
  /**
   * The keywords that can follow this keyword where a name can too (KEYWORD_FOLLOWERS), each with
   * the first words of the statements it is limited to (null: any statement), or null.
   */
  followers: ReadonlyMap<string, readonly string[] | null> | null;
}

const table = new Map<number, Entry[]>();
// Hashes of hyphenated keywords' leading parts (`move`, `end-of`), so `ls-comp` stops at once.
const hyphenPrefixes = new Set<number>();

/** The word hash `h` extended by the char code `c`. */
const step = (h: number, c: number) => (Math.imul(h, 31) + c) | 0;

/** Case-folded hash of `word`, the same as reading it from the input gives. */
function hashOf(word: string) {
  let h = 0;
  for (let i = 0; i < word.length; i++) h = step(h, word.charCodeAt(i));
  return h;
}

/** The entry of the lower-case `word`, or undefined. */
export const findEntry = (word: string): Entry | undefined =>
  table.get(hashOf(word))?.find((entry) => entry.word === word);

function entryFor(word: string): Entry {
  const existing = findEntry(word);
  if (existing) return existing;
  const entry: Entry = {
    word,
    kind: 0,
    func: false,
    term: -1,
    cond: '',
    declaration: false,
    opener: false,
    name: false,
    followers: null,
  };
  const h = hashOf(word);
  table.set(h, [...(table.get(h) ?? []), entry]);
  for (let i = word.indexOf('-'); i > 0; i = word.indexOf('-', i + 1)) {
    hyphenPrefixes.add(hashOf(word.slice(0, i)));
  }
  return entry;
}

/** Gives each word of the list its kind (and term); a word may have one kind only. */
function define(list: readonly string[], props: Partial<Entry>) {
  for (const word of list) {
    const entry = entryFor(word);
    if (entry.kind) throw new Error(`lezer-abap: "${word}" is in two word lists`);
    Object.assign(entry, props);
  }
}

define(KEYWORDS, { kind: KEYWORD });
define(TYPES, { kind: TYPE });
define(TYPE_POSITION_TYPES, { kind: WEAK_TYPE });
define(CONSTANTS, { kind: CONSTANT });
define(SELF, { kind: SELF_KIND });
define(SYSTEM_VARIABLES, { kind: SYSVAR });
// BIT-NOT comes before its operand (`y = BIT-NOT x`), the other operator words after one.
define(['bit-not'], { kind: PREFIX_OPERATOR });
define(
  OPERATOR_WORDS.filter((w) => w !== 'bit-not'),
  { kind: OPERATOR_WORD },
);
for (const [word, term] of BLOCK_TERMS) {
  define([word], { kind: BLOCK, term, cond: BLOCK_CONDS[word] ?? '' });
}
// PROCESS BEFORE OUTPUT / AFTER INPUT / ON ...: the events of dynpro flow logic.
Object.assign(entryFor('process'), { kind: BLOCK, term: terms.FlowEvent, cond: 'process' });
// GET node [LATE | FIELDS ...]: a report event; other GET statements (GET TIME) are keywords.
Object.assign(entryFor('get'), { kind: BLOCK, term: terms.EventKeyword, cond: 'get' });
// PUBLIC SECTION: elsewhere they are keywords (`CREATE PRIVATE`).
for (const word of ['public', 'protected', 'private']) {
  Object.assign(entryFor(word), { kind: BLOCK, term: terms.SectionKeyword, cond: 'section' });
}
for (const word of FUNCTIONS) entryFor(word).func = true;
// Keywords that name fields and parameters in real code (abapGit, RAP).
const NAME_KEYWORDS = wordSet(`
type object data name version id file language package modifier time action value secondary row
number kind key keys count component user text test task state source sort position method class
form function date timestamp timezone code index line column order length offset program read
save create get run handle mode size title level message node parent child root result failed
reported mapped entities entity sign option low high field
`);
for (const word of NAME_KEYWORDS) {
  const entry = findEntry(word);
  if (entry) entry.name = true;
}
for (const line of KEYWORD_FOLLOWERS.trim().split(/\n(?! )/u)) {
  const [word, ...words] = line.split(/\s+/u);
  const followers = new Map<string, readonly string[] | null>();
  let statements: readonly string[] | null = null;
  for (const w of words) {
    if (w.startsWith('@')) statements = w.slice(1).split(',');
    else followers.set(w, statements);
  }
  entryFor(word!).followers = followers;
}
for (const word of ['data', 'final', 'field-symbol']) entryFor(word).declaration = true;
// Words whose next word is the name they declare or call, never a keyword (`CLASS load`).
const OPENERS = wordSet(`
class interface method methods class-methods form perform function module data types constants
statics class-data
`);
for (const word of OPENERS) entryFor(word).opener = true;

/** The characters of a word in the input: their case-folded hash and the offset after them. */
interface Name {
  hash: number;
  end: number;
}

/** A known word in the input: its table entry and the offset after it. */
export interface Word {
  entry: Entry;
  end: number;
}

/**
 * Reads the word characters from `offset` on, going on from the hash `hash`; the first `prefix`
 * characters (a `/namespace/` the caller has checked) belong to the word whatever they are.
 */
export function readName(input: InputStream, offset: number, prefix = 0, hash = 0): Name {
  let end = offset;
  for (let c = input.peek(end); end < offset + prefix || isWord(c); c = input.peek(++end)) {
    hash = step(hash, fold(c));
  }
  return { hash, end };
}

/** The table entry with the hash `hash` that the characters from `start` to `end` spell. */
export function lookup(input: InputStream, hash: number, start: number, end: number) {
  return table.get(hash)?.find((entry) => spells(input, entry.word, start, end));
}

/** Whether the characters from `start` to `end` are `word` in any case (hash collisions differ here). */
function spells(input: InputStream, word: string, start: number, end: number) {
  if (word.length !== end - start) return false;
  for (let i = 0; i < word.length; i++) {
    if (word.charCodeAt(i) !== fold(input.peek(start + i))) return false;
  }
  return true;
}

/**
 * The longest known word (MOVE-CORRESPONDING, END-OF-DEFINITION) that starts with `name`, read at
 * the input position, or null: a hyphen after any other word selects a component.
 */
export function readKnown(input: InputStream, name: Name): Word | null {
  let { hash, end } = name;
  let entry = lookup(input, hash, 0, end);
  let known = entry ? { entry, end } : null;
  while (input.peek(end) === MINUS && isWord(input.peek(end + 1)) && hyphenPrefixes.has(hash)) {
    ({ hash, end } = readName(input, end + 1, 0, step(hash, MINUS)));
    entry = lookup(input, hash, 0, end);
    if (entry) known = { entry, end };
  }
  return known;
}

/** The entry of the word with all its hyphens that starts at `offset`: undefined for a name. */
export function entryAt(input: InputStream, offset: number): Entry | undefined {
  let { hash, end } = readName(input, offset);
  while (input.peek(end) === MINUS) {
    ({ hash, end } = readName(input, end + 1, 0, step(hash, MINUS)));
  }
  return lookup(input, hash, offset, end);
}
