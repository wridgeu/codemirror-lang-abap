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

/** Keywords that name fields and parameters in real code (abapGit, RAP). */
export const NAME_KEYWORDS: readonly string[] = `
type object data name version id file language package modifier time action value secondary row
number kind key keys count component user text test task state source sort position method class
form function date timestamp timezone code index line column order length offset program read
save create get run handle mode size title level message node parent child root result failed
reported mapped entities entity sign option low high field ref common unit left right start stop
decimals append character
`
  .trim()
  .split(/\s+/u);

/**
 * Keywords that are built-in types in type position: the generic `TYPE data` and `TYPE REF TO
 * object`, and those of `CONVERT UTCLONG u` and `WRITE a UNIT u`.
 */
export const KEYWORD_TYPES: ReadonlySet<string> = new Set(['data', 'object', 'utclong', 'unit']);

const KEYWORD_SET: ReadonlySet<string> = new Set([...KEYWORDS, ...KEYWORD_TYPES]);

/** Whether the tokenizer can read `word` as a keyword or block word. */
export const readsAsKeyword = (word: string): boolean =>
  KEYWORD_SET.has(word) || BLOCK_TERMS.has(word);
