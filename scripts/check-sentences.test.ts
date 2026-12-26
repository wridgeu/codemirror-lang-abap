// Checks the parser on random sentences of abaplint's statement matchers (@abaplint/core, a dev
// dependency only), with a plain name for each operand, and of its operands: it reads every keyword
// in them as one. What goes by the words around a word (KEYWORD_FOLLOWERS, names.ts, context.ts) is
// checked here all together, on more kinds of statements than real code and the tree tests have.
import assert from 'node:assert/strict';
import { it } from 'node:test';

import abaplint from '@abaplint/core';
import { parser } from 'lezer-abap';

import { readsAsKeyword } from '../packages/lezer-abap/src/keywords.ts';
import {
  type Combi,
  children,
  isOperand,
  kind,
  statementMatchers,
  wordsOf,
} from './abaplint-grammar.ts';

/** What sentences are made of. */
interface Pattern {
  name: string;
  matcher: Combi;
  /** What the sentences start with. */
  start?: string;
}

const SENTENCES_PER_PATTERN = 200;
// An operand: `aa = VALUE #( ... ).`. It has the most forms, so there are more sentences of it.
const OPERAND: Pattern = {
  name: 'Source',
  matcher: new abaplint.Expressions.Source().getRunnable() as unknown as Combi,
  start: 'aa = ',
};
const PATTERNS: readonly Pattern[] = [
  ...statementMatchers(),
  ...Array.from({ length: 20 }, () => OPERAND),
];
// Expressions nest this deep at most.
const DEPTH = 6;

// Keywords that the parser reads as names after all, by statement and with the token before.
const KNOWN_GAPS: readonly RegExp[] = [
  // The end of a structure that the sentence does not begin.
  /^\w+End: \S+ end$/u,
  // `PROVIDE * * FROM`: the second star is no operator.
  /^Provide: \* from$/u,
  // `INTO (@a, NEW @b)`: a column can be called NEW.
  /: , new$/u,
  // `FIELDS a, WHERE`: abaplint takes a comma behind the last column.
  /^With(?:Loop)?: , (?!join$)\S+$/u,
  // `MAPPING a = DEFAULT b`: so can a variable be called DEFAULT.
  /^Source: = default$/u,
  // `WRITE / NO-GAP`, `ULINE / NO-GAP`: in real code an operand follows the slash.
  /^(?:Write|Uline): \/ \S+$/u,
  // `ORDER BY a OFFSET b`: ABAP takes a number or `@b` there, so OFFSET is one more column.
  /^(?:DeleteDatabase|With(?:Loop)?): \S+ offset$/u,
  // `WITH KEY a LENGTH b DECIMALS c`: abaplint takes both behind any type.
  /^CreateData: \S+ (?:length|decimals)$/u,
  // `MODIFY LINE ... LINE FORMAT COLOR = c`.
  /^ModifyLine: \S+ (?:color|hotspot|input|intensified|inverse)$/u,
];

// What stands for abaplint's punctuation tokens, which are also named after the blanks around them
// (WParenLeft for ` (`), and for its names, the first that fits. String templates and association
// paths are left out: they stand where a name can.
const PUNCTUATION: ReadonlyMap<string, string> = new Map([
  ['ParenLeft', '('],
  ['ParenRight', ')'],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Dash', '-'],
  ['Plus', '+'],
  ['InstanceArrow', '->'],
  ['StaticArrow', '=>'],
  ['At', '@'],
  ['Colon', ':'],
  ['StringTemplateBegin', '|{ '],
  ['StringTemplateMiddle', ' }{ '],
  ['StringTemplateEnd', ' }|'],
]);
const NAMES = "aa <fs> 1 'a' `a` zif~aa * # e001 0001 001 pf5 %aa &1".split(' ');

/** A token of a sentence. Punctuation has its blanks in the text, two words get one between them. */
interface Token {
  text: string;
  is: 'keyword' | 'name' | 'punctuation';
}

/** The text for an abaplint token called `token`, or null for one that is left out. */
function punctuation(token: string) {
  const [, before, name, after] = /^(W?)(\w+?)(W?)$/u.exec(token)!;
  const text = PUNCTUATION.get(name!);
  if (!text) return null;
  // Signs only directly before their operand: `aa - 1` and `aa+` would go on the name before.
  if (/[+-]$/u.test(text) && (after || (text === '+' && !before))) return null;
  return `${before && ' '}${text}${after && ' '}`;
}

/** The tokens of a combinator without parts, null for a dead end; undefined if it has parts. */
function leaf(c: Combi): Token[] | null | undefined {
  const words = wordsOf(c);
  if (words.length) {
    return words.map((text) => ({ text, is: /^[a-z]/u.test(text) ? 'keyword' : 'name' }));
  }
  if (isOperand(c)) return [{ text: 'aa', is: 'name' }];
  switch (kind(c)) {
    case 'Regex': {
      const text = NAMES.find((name) => c.regexp!.test(name));
      return text === undefined ? null : [{ text, is: 'name' }];
    }
    case 'Token': {
      const text = punctuation(c.name!);
      return text === null ? null : [{ text, is: 'punctuation' }];
    }
    case 'StopBefore1':
    case 'StopBefore2':
      return [];
    case 'FailCombinator':
    case 'FailStar':
      return null;
    default:
      return undefined;
  }
}

/** Where the sentence is made: with `random`, inside of the expressions `inside`. */
interface Making {
  /** A random number below `n`. */
  random: (n: number) => number;
  inside: readonly string[];
}

/** Random tokens that `c` matches, or null for a dead end: no name fits, or it nests too deep. */
function tokensOf(c: Combi, making: Making): Token[] | null {
  const own = leaf(c);
  if (own !== undefined) return own;
  const { random } = making;
  const parts = children(c);
  const k = kind(c);
  if (c.getRunnable) return expression(k, parts, making);
  if (k.startsWith('Alternative')) return oneOf(parts, making);
  if (k.startsWith('Optional')) return all(repeated(parts[0]!, random(2)), making) ?? [];
  if (k.startsWith('Star')) return all(repeated(parts[0]!, random(3)), making) ?? [];
  if (k.startsWith('Plus')) return all(repeated(parts[0]!, 1 + random(2)), making);
  return all(k === 'Permutation' ? shuffled(parts, random) : parts, making);
}

const repeated = (c: Combi, n: number) => Array.from({ length: n }, () => c);

const shuffled = (parts: Combi[], random: Making['random']) =>
  parts
    .map((part) => ({ part, at: random(1000) }))
    .toSorted((a, b) => a.at - b.at)
    .map(({ part }) => part);

/** The tokens of all `parts` in a row, null if one is a dead end. */
function all(parts: Combi[], making: Making) {
  const tokens = parts.map((part) => tokensOf(part, making));
  return tokens.every((t) => t !== null) ? tokens.flat() : null;
}

/** The tokens of a random one of `parts`, or of the next that is no dead end. */
function oneOf(parts: Combi[], making: Making) {
  const start = making.random(parts.length);
  for (const part of [...parts.slice(start), ...parts.slice(0, start)]) {
    const tokens = tokensOf(part, making);
    if (tokens) return tokens;
  }
  return null;
}

/** The tokens of the expression `name`, made of `parts`: one name if no keyword is outside brackets. */
function expression(name: string, parts: Combi[], { random, inside }: Making): Token[] | null {
  if (inside.includes(name) || inside.length === DEPTH) return null;
  const tokens = all(parts, { random, inside: [...inside, name] });
  if (tokens?.[0]?.is !== 'name') return tokens;
  let depth = 0;
  for (const { text, is } of tokens) {
    depth += nesting(text);
    if (is === 'keyword' && depth === 0) return tokens;
  }
  return [{ text: 'aa', is: 'name' }];
}

/** 1 for an opening bracket, -1 for a closing one, else 0. */
const nesting = (text: string) => Number(/[([]/u.test(text)) - Number(/[)\]]/u.test(text));

/** A keyword in a sentence: where it starts, with the token before it. */
interface Keyword {
  word: string;
  from: number;
  before: string;
}

/** A random sentence with its keywords, or null if the pattern's tokens make none. */
function sentence({ matcher, start = '' }: Pattern, random: Making['random']) {
  const tokens = tokensOf(matcher, { random, inside: [] });
  if (!tokens) return null;
  let text = start;
  let depth = 0;
  const keywords: Keyword[] = [];
  for (const [i, token] of tokens.entries()) {
    const last = tokens[i - 1];
    if (last && last.is !== 'punctuation' && token.is !== 'punctuation') text += ' ';
    if (token.is === 'keyword') {
      keywords.push({ word: token.text, from: text.length, before: last?.text.trim() ?? '' });
    }
    text += token.text;
    depth += nesting(token.text);
  }
  // abaplint also takes one bracket without the other. `write(10)` calls a method.
  return depth === 0 && !/^[\w-]+\(/u.test(text) ? { text: `${text}.`, keywords } : null;
}

const KEYWORD_NODES =
  /^(?:[A-Z_]+|Keyword|LogicalOperator|OperatorWord|EventKeyword|SectionKeyword|DeclarationKeyword)$/u;

/** The first keyword in `text` that the parser reads as something else: later ones can follow. */
function misread(text: string, keywords: readonly Keyword[]) {
  const tree = parser.parse(text);
  return keywords.find(({ word, from }) => {
    const end = from + word.length;
    // Words that are no keywords to the parser on purpose, and one directly before `(`, a function.
    if (!readsAsKeyword(word) || text[end] === '(') return false;
    const node = tree.resolve(from, 1);
    return !KEYWORD_NODES.test(node.name) || node.from !== from || node.to !== end;
  });
}

/** Random numbers below `n`, always the same ones: a failure shows again. */
function randomFrom(seed: number): Making['random'] {
  let state = seed;
  return (n) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7f_ff_ff_ff;
    return (state >> 8) % n;
  };
}

it('reads the keywords of random abaplint statements as keywords', () => {
  // The shortest sentence for each keyword read otherwise.
  const wrong = new Map<string, string>();
  let read = 0;
  for (const [i, pattern] of PATTERNS.entries()) {
    const random = randomFrom(i);
    for (let n = 0; n < SENTENCES_PER_PATTERN; n++) {
      const made = sentence(pattern, random);
      const found = made && misread(made.text, made.keywords);
      read += made?.keywords.length ?? 0;
      if (!found) continue;
      const place = `${pattern.name}: ${found.before} ${found.word}`;
      const shortest = wrong.get(place);
      if (!shortest || made.text.length < shortest.length) wrong.set(place, made.text);
    }
  }
  assert.ok(read > 200_000, `only ${read} keywords read`);
  const unknown = [...wrong].filter(([place]) => !KNOWN_GAPS.some((gap) => gap.test(place)));
  assert.deepEqual(Object.fromEntries(unknown), {});
  const stale = KNOWN_GAPS.filter((gap) => ![...wrong.keys()].some((place) => gap.test(place)));
  assert.deepEqual(stale, [], 'no longer a gap');
});
