import * as terms from './parser.terms.ts';
import { EVENTS, KEYWORDS } from './words.ts';

// Which words read as keywords, apart from the generated KEYWORD_FOLLOWERS: the follower
// generator (scripts/keyword-followers.ts) needs this to write followers.ts.

/**
 * The block words with their terms: the report events, and the grammar's all-caps terms, the word
 * being the term name in lower case with `-` for `_` (END_OF_DEFINITION). CATCH SYSTEM-EXCEPTIONS
 * is CATCH plus a look ahead.
 */
export const BLOCK_TERMS: ReadonlyMap<string, number> = new Map([
  ...EVENTS.map((word): [string, number] => [word, terms.EventKeyword]),
  ...Object.entries(terms)
    .filter(([name, term]) => name === name.toUpperCase() && term !== terms.CATCH_SYSTEM_EXCEPTIONS)
    .map(([name, term]): [string, number] => [name.toLowerCase().replaceAll('_', '-'), term]),
]);

const KEYWORD_SET: ReadonlySet<string> = new Set(KEYWORDS);

/** Whether the tokenizer can read `word` as a keyword or block word. */
export const readsAsKeyword = (word: string): boolean =>
  KEYWORD_SET.has(word) || BLOCK_TERMS.has(word);
