import assert from 'node:assert/strict';
import { it } from 'node:test';

import * as entry from 'lezer-abap';

it('exports the parser by package name', () => {
  assert.deepEqual(Object.keys(entry), ['parser']);
  const tree = entry.parser.parse('IF a = 1.\nENDIF.');
  assert.equal(
    tree.toString(),
    'Program(IfBlock(BlockHeader(IF,Identifier,Operator,Number,"."),ENDIF,"."))',
  );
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
