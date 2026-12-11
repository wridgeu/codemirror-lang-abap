import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import * as entry from 'lezer-abap';

import * as terms from '../src/parser.terms.ts';

it('exports the parser by package name', () => {
  assert.deepEqual(Object.keys(entry), ['parser']);
  const tree = entry.parser.parse('IF a = 1.\nENDIF.');
  assert.equal(
    tree.toString(),
    'Program(IfBlock(BlockHeader(IF,Identifier,Operator,Number,"."),ENDIF,"."))',
  );
});

it('names only grammar terms in the tokenizer', () => {
  // `terms.X` with a misspelt X is undefined at run time, so the tokenizer would emit nothing.
  const source = readFileSync(new URL('../src/tokens.ts', import.meta.url), 'utf8');
  const used = new Set([...source.matchAll(/(?<![.\w])terms\.(\w+)/gu)].map((m) => m[1] ?? ''));
  assert.ok(used.size > 10);
  const ids = new Map(Object.entries(terms));
  for (const name of used) assert.equal(typeof ids.get(name), 'number', `terms.${name}`);
});

it('tracks every block and branch in the block context', () => {
  // A block the context does not push and pop would let incremental parses reuse statements read
  // outside it inside it (tokens.ts, blockContext).
  const source = readFileSync(new URL('../src/tokens.ts', import.meta.url), 'utf8');
  const nodes = Object.keys(terms).filter((name) => /^[A-Z]\w*(?:Block|Branch)$/u.test(name));
  assert.ok(nodes.length > 30);
  for (const name of nodes) {
    if (name !== 'StructBlock') assert.match(source, new RegExp(`terms\\.${name}\\]`, 'u'), name);
  }
});

it('exports the word lists as lezer-abap/words', async () => {
  const words = await import('lezer-abap/words');
  assert.deepEqual(Object.keys(words).toSorted(), [
    'CONSTANTS',
    'CONTEXT_KEYWORDS',
    'EVENTS',
    'FUNCTIONS',
    'KEYWORDS',
    'OPERATOR_WORDS',
    'SELF',
    'SYSTEM_VARIABLES',
    'TYPES',
    'TYPE_POSITION_TYPES',
  ]);
  assert.ok(words.KEYWORDS.includes('move-corresponding'));
  assert.ok(Object.isFrozen(words.KEYWORDS));
});
