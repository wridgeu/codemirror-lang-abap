// Reads abaplint's statement matchers (@abaplint/core, a dev dependency only) for the words next to
// each other in a statement: where a block word goes on a statement (check-blocks.test.ts) and
// which keywords follow a keyword (keyword-followers.ts).
import abaplint from '@abaplint/core';

/** How a walk reads the matchers. */
interface Walk {
  /** Also the words in brackets and string templates. */
  brackets: boolean;
  /** An operand (Source, Target, ...) as a name, not as the words it can start with. */
  operands: boolean;
}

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
export const START = '<start>';
const END = '<end>';
export const NAME = '<name>';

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
function wordSets(nodes: Combi[], walk: Walk) {
  const sets = new Map<Combi, Sets>(
    nodes.map((c) => [c, { first: new Set(), last: new Set(), empty: false }]),
  );
  const at = (c: Combi) => sets.get(c)!;
  for (let changed = true; changed;) {
    changed = false;
    for (const c of nodes) {
      const own = at(c);
      const size = own.first.size + own.last.size;
      const { first, last, empty } = combine(c, at, walk);
      for (const w of first) own.first.add(w);
      for (const w of last) own.last.add(w);
      if (own.first.size + own.last.size !== size || (empty && !own.empty)) changed = true;
      own.empty ||= empty;
    }
  }
  return at;
}

/** The sets of a combinator that matches one token (or one operand), or null. */
function leafSets(c: Combi, walk: Walk) {
  if (walk.operands && isOperand(c)) return { first: [NAME], last: [NAME], empty: false };
  const words = wordsOf(c);
  if (words.length) return { first: [words[0]!], last: [words.at(-1)!], empty: false };
  const k = kind(c);
  if (k === 'Regex') return { first: [NAME], last: [NAME], empty: false };
  if (k === 'Token') return { first: [`(${c.name})`], last: [`(${c.name})`], empty: false };
  return k === 'StopBefore1' || k === 'StopBefore2' ? { first: [], last: [], empty: true } : null;
}

/** One step of wordSets for `c`, from its children's sets so far. */
function combine(c: Combi, at: (c: Combi) => Sets, walk: Walk) {
  const leaf = leafSets(c, walk);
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

// Expressions that are one operand: the tokenizer reads the words they start with (VALUE #( ),
// DATA( ), NEW, CAST, text symbols, SQL functions) by what follows them, not by the word before.
const OPERANDS =
  /^((Simple)?(Source|Target)\d?|SQL(Source|SourceSimple|Aggregation|Function)|Inline.*|TextElement|MethodCallChain)$/u;
const isOperand = (c: Combi) => c.getRunnable !== undefined && OPERANDS.test(kind(c));

/** Words before and after a combinator in one statement. */
interface Around {
  before: Set<string>;
  after: Set<string>;
}

/** The words before and after each combinator of a statement, carried down from the statement. */
function aroundIn(matcher: Combi, at: (c: Combi) => Sets, walk: Walk) {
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
    spread(c, around.get(c)!, { at, reach, walk });
  }
  return around;
}

// What an operand's words have around them when the operand is read as a name.
const INSIDE: Around = { before: new Set([START]), after: new Set([END]) };

/** What spread carries the words with: the word sets, where they go (`reach`), the walk. */
interface Spreading {
  at: (c: Combi) => Sets;
  reach: (c: Combi, before: Iterable<string>, after: Iterable<string>) => void;
  walk: Walk;
}

/**
 * Carries the words around `c` down to its children (`reach`). Inside an operand read as a name,
 * the words around it are not next to its own.
 */
function spread(c: Combi, around: Around, spreading: Spreading) {
  const { at, reach, walk } = spreading;
  const kids = children(c);
  const k = kind(c);
  if (k === 'Sequence') return spreadSequence(kids, around, spreading);
  const { before, after } = walk.operands && isOperand(c) ? INSIDE : around;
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

/** spread for the parts of a sequence: each between its neighbours, in brackets if walk says. */
function spreadSequence(kids: Combi[], { before, after }: Around, spreading: Spreading) {
  const { at, reach, walk } = spreading;
  const sets = kids.map(at);
  let depth = 0;
  for (const [j, x] of kids.entries()) {
    if (j > 0 && only(sets[j - 1]!.last, OPENS)) depth++;
    if (only(sets[j]!.first, CLOSES)) depth = Math.max(depth - 1, 0);
    if (depth === 0 || walk.brackets) reach(x, edge(sets, j, -1, before), edge(sets, j, 1, after));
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

/** A word in a statement, with the words that can come before and after it. */
export interface Place {
  word: string;
  before: string[];
  after: string[];
}

/** The words of each abaplint statement, by statement, with the words it starts with. */
export function wordPlaces(walk: Walk) {
  const statements = abaplint.ArtifactsABAP.getStatements().map((s) => {
    const matcher = s.getMatcher();
    return {
      name: s.constructor.name,
      first: matcher.first().map((w) => w.toLowerCase()),
      matcher: matcher as unknown as Combi,
    };
  });
  const nodes = new Set<Combi>();
  const collect = (c: Combi) => {
    if (nodes.has(c)) return;
    nodes.add(c);
    for (const child of children(c)) collect(child);
  };
  for (const { matcher } of statements) collect(matcher);
  const at = wordSets([...nodes], walk);
  return statements.map(({ name, first, matcher }) => ({
    name,
    first,
    places: [...aroundIn(matcher, at, walk)].flatMap(([c, around]) => placesOf(wordsOf(c), around)),
  }));
}

/** The places of `words` (one Word or WordSequence) between the words `around` it. */
function placesOf(words: string[], { before, after }: Around): Place[] {
  return words.map((word, i) => ({
    word,
    before: i === 0 ? [...before] : [words[i - 1]!],
    after: i === words.length - 1 ? [...after] : [words[i + 1]!],
  }));
}
