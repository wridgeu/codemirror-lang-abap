import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import * as entry from 'lezer-abap';
import * as terms from '../src/parser.terms.js';

it('exports the parser by package name', () => {
  assert.deepEqual(Object.keys(entry), ['parser']);
  const tree = entry.parser.parse('IF a = 1.\nENDIF.');
  assert.equal(
    tree.toString(),
    'Program(IfBlock(BlockHeader(IF,Identifier,Operator,Number,"."),ENDIF,"."))'
  );
});

it('names only grammar terms in the tokenizer', () => {
  // `terms.X` with a misspelt X is undefined at run time, so the tokenizer would emit nothing.
  const source = readFileSync(new URL('../src/tokens.js', import.meta.url), 'utf8');
  const used = new Set([...source.matchAll(/(?<![.\w])terms\.(\w+)/g)].map((m) => m[1]));
  assert.ok(used.size > 10);
  for (const name of used) assert.equal(typeof terms[name], 'number', `terms.${name}`);
});
