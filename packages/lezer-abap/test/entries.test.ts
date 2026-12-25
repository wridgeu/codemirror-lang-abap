import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { InputStream } from '@lezer/lr';

import { readName, wordSet } from '../src/entries.ts';
import { parser } from '../src/index.ts';

const hashOf = (word: string) => {
  const input: Pick<InputStream, 'peek'> = { peek: (i) => word.charCodeAt(i) };
  return readName(input as InputStream, 0).hash;
};

/** The node of the last word of `source`, which ends in a period. */
const lastWord = (source: string) => parser.parse(source).resolve(source.length - 1, -1).name;

it('takes the words of a list with any blanks around them', () => {
  assert.deepEqual([...wordSet('\n  if  else\n  do\n')], ['if', 'else', 'do']);
});

it('reads a name that has the hash of a keyword as a name', () => {
  for (const [name, keyword] of Object.entries({
    f1: 'do',
    k0: 'in',
    q4: 'or',
    c5: 'as',
    n6: 'lt',
    fq4: 'for',
    sg6: 'set',
    // Longer names that also start like it.
    if_qyhyokt: 'if',
    do_aeb4eb2: 'do',
    loop_c9_x4ys: 'loop',
  })) {
    assert.equal(hashOf(name), hashOf(keyword), `${name} and ${keyword}`);
    assert.equal(lastWord(`PERFORM f USING a ${name}.`), 'Identifier', name);
    assert.notEqual(lastWord(`PERFORM f USING a ${keyword}.`), 'Identifier', keyword);
  }
  // GET with a node, not with a keyword, is an event.
  assert.equal(parser.parse('GET f1.\nx = 1.').topNode.firstChild!.name, 'EventBlock');
});
