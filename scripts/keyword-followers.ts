// Derives KEYWORD_FOLLOWERS (packages/lezer-abap/src/followers.ts) from abaplint's statement
// matchers: the keywords that can stand where a name can too, by what comes before them. `npm run
// generate:followers` writes the file (write-followers.ts); check-followers.test.ts keeps it in
// step with abaplint.
import { NAME_KEYWORDS, readsAsKeyword } from '../packages/lezer-abap/src/keywords.ts';
import { END, NAME, type Place, wordPlaces } from './abaplint-grammar.ts';

export const FOLLOWERS_FILE = new URL('../packages/lezer-abap/src/followers.ts', import.meta.url);

// A keyword directly before `(` or before `=` is read by that: a function, DATA( ), a template's
// option.
const READ_BY = /^(?:=|\(ParenLeftW?\))$/u;
const CLOSER = /^(?:[)\]]|\((?:W?(?:Paren|Bracket)RightW?|StringTemplateEnd)\))$/u;
const PLAIN_WORD = /^[a-z][\w-]*$/u;

// A pair of keywords seen in statements starting with at most this many words keeps that list:
// elsewhere the second word is a name (`SELECTION-SCREEN BEGIN OF LINE`, `TYPES BEGIN OF line`).
const MAX_STATEMENTS = 3;

// What a keyword that also names things can follow apart from keywords, as KEYWORD_FOLLOWERS
// writes it: an operand (outside of brackets or in them), an opening bracket, no word at all.
const OPERAND = '+';
const OPERAND_IN_BRACKETS = '(+';
const STATEMENT_START = '.';
const SIGNS = [OPERAND, OPERAND_IN_BRACKETS, '(', '[', STATEMENT_START];
const NAMES = new Set(NAME_KEYWORDS);

/** What can follow a word or sign: the words, with the first words of the statements that have it. */
type Followers = Map<string, Map<string, Set<string>>>;

/** Adds `words` to the followers of `before`, with the statement's first words. */
function addFollowers(followers: Followers, before: string, words: string[], first: string[]) {
  let known = followers.get(before);
  if (!known) followers.set(before, (known = new Map()));
  for (const word of words) known.set(word, new Set([...(known.get(word) ?? []), ...first]));
}

/** Whether `word` before another is an operand there: it reads as a name if it is no keyword. */
const endsOperand = (word: string) =>
  word === NAME || CLOSER.test(word) || (PLAIN_WORD.test(word) && !readsAsKeyword(word));

/** The word at a place as a follower: `boxed.` too if an operand or the statement can end there. */
const formsOf = ({ word, after }: Place) => [
  ...(after.every((w) => READ_BY.test(w)) ? [] : [word]),
  ...(after.some((w) => w === END || w === ',' || CLOSER.test(w)) ? [`${word}.`] : []),
];

/** The signs for what comes before a place, apart from keywords. */
function signsBefore({ before, inBrackets }: Place) {
  const signs: string[] = [];
  if (before.some(endsOperand)) signs.push(inBrackets ? OPERAND_IN_BRACKETS : OPERAND);
  if (before.some((w) => /^\((?:W?ParenLeft.*)?$/u.test(w))) signs.push('(');
  if (before.some((w) => /^(?:\[|\(W?BracketLeft.*)$/u.test(w))) signs.push('[');
  return signs;
}

/** The words that can follow each keyword and sign in abaplint's statements. */
function followersIn(statements: ReturnType<typeof wordPlaces>) {
  const followers: Followers = new Map();
  for (const { first, places } of statements) {
    for (const place of places) {
      const signs = NAMES.has(place.word) ? signsBefore(place) : [];
      const before = [...signs, ...place.before.filter(readsAsKeyword)];
      for (const w of before) addFollowers(followers, w, formsOf(place), first);
    }
    const names = first.filter((w) => NAMES.has(w));
    addFollowers(followers, STATEMENT_START, names, ['']);
  }
  return followers;
}

/**
 * The signs, then, sorted, the keywords a name can follow: the keywords that can follow each, with
 * the first words of the statements that have the pair ('' for any).
 */
function keywordFollowers(): Map<string, Map<string, string>> {
  const statements = wordPlaces({ brackets: true, operands: true });
  const followers = followersIn(statements);
  // abaplint omits these additions after ORDER BY PRIMARY KEY in a standalone SELECT.
  addFollowers(followers, 'key', ['up', 'offset', 'bypassing'], ['select']);
  // abaplint has no common table expressions there: OPEN CURSOR c FOR WITH +cte AS ( ... ) SELECT.
  addFollowers(followers, 'for', ['with'], ['open']);
  // Nor the cardinality in WITH +cte AS ( ... ) WITH ASSOCIATIONS ( JOIN TO ONE t AS _b ON ... ).
  addFollowers(followers, 'join', ['to'], ['with']);
  // Nor in READ TABLE a WHERE (`TRANSPORTING NO FIELDS WHERE a = 1`) and `COMPARING ALL FIELDS`.
  addFollowers(followers, 'fields', ['where'], ['read']);
  addFollowers(followers, 'comparing', ['all'], ['read']);
  const beforeName = statements
    .flatMap(({ places }) => places)
    .filter(({ word, after }) => after.includes(NAME) && readsAsKeyword(word));
  const keywords = new Set([...SIGNS, ...beforeName.map(({ word }) => word).toSorted()]);
  return new Map(Array.from(keywords, (w) => [w, statementsOf(w, followers.get(w) ?? new Map())]));
}

/**
 * The keywords in `words` that can follow `before`, with their statements: '' for any, where it is
 * in one that starts with a name or behind a keyword in more than MAX_STATEMENTS. Behind an operand
 * most keywords are in many statements, outside of brackets also in those that start with a name.
 */
function statementsOf(before: string, words: ReadonlyMap<string, ReadonlySet<string>>) {
  const statements = new Map<string, string>();
  for (const word of [...words.keys()].toSorted()) {
    if (!readsAsKeyword(word.replace('.', ''))) continue;
    const first = [...words.get(word)!].toSorted();
    const plain = first.filter((w) => PLAIN_WORD.test(w));
    const few = before === OPERAND_IN_BRACKETS || first.length <= MAX_STATEMENTS;
    const limited = before === OPERAND || (few && first.length === plain.length);
    statements.set(word, limited ? plain.join(',') : '');
  }
  for (const [w, first] of statements) if (statements.get(`${w}.`) === first) statements.delete(w);
  return statements;
}

const WIDTH = 100;

/** One keyword's line: its followers for any statement, then `@first,...` and theirs. */
function followerWords(word: string, pairs: Map<string, string>) {
  const groups = new Map<string, string[]>([['', []]]);
  for (const [w, statements] of pairs) {
    let group = groups.get(statements);
    if (!group) groups.set(statements, (group = []));
    group.push(w);
  }
  const words = [word];
  for (const [key, ws] of groups) {
    if (key) words.push(`@${key}`);
    words.push(...ws);
  }
  return words;
}

/** The source of followers.ts: one line per keyword, wrapped with indented lines. */
export function followersSource() {
  const lines: string[] = [];
  for (const [word, pairs] of keywordFollowers()) {
    const [first, ...words] = followerWords(word, pairs);
    let line = first!;
    for (const w of words) {
      if (line.length + 1 + w.length > WIDTH) {
        lines.push(line);
        line = ' ';
      }
      line += ` ${w}`;
    }
    lines.push(line);
  }
  return `// Generated by \`npm run generate:followers\` (scripts/keyword-followers.ts) from abaplint's
// statement matchers: do not edit.

/**
 * Each line: a keyword a name can follow, then the keywords that can follow it in a statement (a
 * line goes on indented). Another keyword after it is a name: \`INTO error\`, \`LOOP AT keys\`.
 * The words after \`@first,...\` follow it only in statements starting with one of those words, and
 * \`line.\` is LINE where its operand or statement can end behind it.
 *
 * The first lines have the keywords that also name things behind what is no keyword: \`+\` an
 * operand outside of brackets, \`(+\` one in brackets, \`(\`, \`[\`, and \`.\` for the start of a
 * statement. Another such keyword there is a name: \`CONCATENATE a text INTO\`.
 *
 * Operands are left out: the tokenizer reads the words they start with (VALUE #( ), DATA( )) by
 * what follows them.
 */
export const KEYWORD_FOLLOWERS = \`
${lines.join('\n')}
\`;
`;
}
