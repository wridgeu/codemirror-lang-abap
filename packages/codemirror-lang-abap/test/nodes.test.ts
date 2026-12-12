import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parser } from 'lezer-abap';

import {
  CHAIN,
  DEFINITIONS,
  KEYWORD,
  NAME_TOKENS,
  NAMES,
  PROCEDURES,
  SELECTORS,
} from '../src/nodes.ts';

const types = new Set(parser.nodeSet.types.map((type) => type.name));

describe('node categories', () => {
  it('name node types the parser has', () => {
    for (const set of [NAMES, SELECTORS, CHAIN, NAME_TOKENS, PROCEDURES, DEFINITIONS]) {
      assert.ok(set.size > 0);
      for (const name of set) assert.ok(types.has(name), name);
    }
  });

  it('read keyword nodes as keywords and no other node', () => {
    const keywords = new Set([...types].filter((name) => KEYWORD.test(name)));
    for (const name of [
      'Keyword',
      'OperatorWord',
      'EventKeyword',
      'SectionKeyword',
      'DeclarationKeyword',
      'IF',
      'END_OF_DEFINITION',
    ])
      assert.ok(keywords.has(name), name);
    for (const name of [...NAME_TOKENS, ...SELECTORS, 'Self', 'Statement', 'Program'])
      assert.ok(!keywords.has(name), name);
  });
});
