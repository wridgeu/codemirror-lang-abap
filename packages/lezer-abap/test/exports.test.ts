import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { it } from 'node:test';

import { fileTests } from '@lezer/generator/test';
import type { ContextTracker, InputStream, Stack } from '@lezer/lr';
import * as entry from 'lezer-abap';

import * as terms from '../src/parser.terms.ts';
import { parser } from '../src/parser.ts';
import { blockContext } from '../src/tokens.ts';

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

// BEGIN OF ... END OF (StructBlock) holds no statements: the block context leaves it out.
const tracked = (name: string) =>
  /^[A-Z]\w*(?:Block|Branch)$/u.test(name) && name !== 'StructBlock';

/**
 * Runs the block context over the tokens and nodes of `text`'s tree as the parser shifts and
 * reduces them: each block or branch must push one frame on its opener, the innermost one when
 * its node ends, and pop it there. Returns the names of the blocks and branches met.
 */
function checkBlockContext(text: string, name: string) {
  const met = new Set<string>();
  let context = tracker.start;
  const depths: number[] = [];
  parser.parse(text).iterate({
    enter(node) {
      if (tracked(node.name)) depths.push(context.depth);
      if (!node.node.firstChild) context = tracker.shift(context, node.type.id, ...NO_STREAM);
    },
    leave(node) {
      if (!node.node.firstChild) return;
      const before = context.depth;
      context = tracker.reduce(context, node.type.id, ...NO_STREAM);
      if (!tracked(node.name)) return;
      const depth = depths.pop();
      assert.deepEqual([before, context.depth], [depth! + 1, depth], `${node.name} in "${name}"`);
      met.add(node.name);
    },
  });
  return met;
}
// The tracker's declarations hide the spec it keeps; blockContext reads neither stack nor input.
const tracker = blockContext as unknown as Required<
  ConstructorParameters<typeof ContextTracker<{ depth: number }>>[0]
>;
const NO_STREAM = [null, null] as unknown as [Stack, InputStream];

it('opens a block context frame on each opener and closes it with its node', () => {
  // A block the context does not push and pop would let incremental parses reuse statements read
  // outside it inside it (tokens.ts, blockContext).
  const met = new Set<string>();
  for (const file of readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.txt'))) {
    const tests = fileTests(readFileSync(new URL(file, import.meta.url), 'utf8'), file);
    // Error recovery may leave frames open: only trees without errors are checked.
    for (const { name, text, expected } of tests) {
      if (expected.includes('⚠')) continue;
      for (const node of checkBlockContext(text, name)) met.add(node);
    }
  }
  const nodes = Object.keys(terms).filter(tracked);
  assert.deepEqual(
    nodes.filter((name) => !met.has(name)),
    [],
  );
  // `tracked` picks both what is checked and what is expected: names fixed here keep a predicate
  // that matches nothing from passing.
  const representative =
    'IfBlock ElseIfBranch ElseBranch CaseBlock WhenBranch TryBlock CatchBranch LoopBlock ClassBlock MethodBlock FormBlock EventBlock';
  assert.deepEqual(
    representative.split(' ').filter((name) => !met.has(name)),
    [],
  );
  assert.ok(met.size >= 30, `${met.size} blocks and branches checked`);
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

it('restores block depth and token context when reusing parsed headers', () => {
  const sources = [
    'METHOD run. IF ready. ELSEIF pending. ENDIF. ENDMETHOD.',
    'FORM show. LOOP AT rows INTO row. ENDLOOP. ENDFORM.',
    'SELECT * FROM t INTO wa. ENDSELECT.',
    'WITH +q AS ( SELECT id FROM t ) SELECT * FROM +q INTO wa. ENDWITH.',
    'CASE n. WHEN 1. ENDCASE.',
    'TRY. CATCH cx_root. ENDTRY.',
  ];
  for (const source of sources) {
    checkReuse(source, ['BlockHeader']);
  }
});

function hashInside(...outer: number[]) {
  let context = tracker.start;
  for (const term of [...outer, terms.IF]) context = tracker.shift(context, term, ...NO_STREAM);
  return tracker.hash(context);
}

it('separates incremental contexts when a surrounding loop or procedure changes', () => {
  const hashes = [
    hashInside(),
    hashInside(terms.LOOP),
    hashInside(terms.SELECT),
    hashInside(terms.FORM),
    hashInside(terms.METHOD),
    hashInside(terms.TRY),
    hashInside(terms.CASE),
  ];
  assert.equal(new Set(hashes).size, hashes.length);
  assert.equal(hashInside(terms.WITH), hashInside(terms.SELECT));
  assert.equal(hashInside(terms.SELECT, terms.LOOP), hashInside(terms.LOOP));
  assert.equal(hashInside(terms.LOOP, terms.WITH), hashInside(terms.WITH));
});

it('preserves the expression context across reuse of operands, operators and comments', () => {
  checkReuse('IF a = - b.\n  result = ( a + b ) * |{ b }|. " comment\nENDIF.', [
    'Operator',
    'Identifier',
    'StringTemplate',
    'LineComment',
    'ParenGroup',
    'Statement',
    'IfBlock',
    'Program',
  ]);
});

// Reuse must leave the same context as shifting and reducing the entire subtree.
function checkReuse(source: string, names: string[]) {
  const tree = parser.parse(source);
  assert.ok(!tree.toString().includes('⚠'), source);
  const reusable = new Set(names);
  let context = tracker.start;
  const seen = new Set<string>();
  const before: (typeof context)[] = [];
  tree.iterate({
    enter(ref) {
      if (reusable.has(ref.name)) before.push(context);
      if (!ref.node.firstChild) context = tracker.shift(context, ref.type.id, ...NO_STREAM);
    },
    leave(ref) {
      if (ref.node.firstChild) context = tracker.reduce(context, ref.type.id, ...NO_STREAM);
      if (!reusable.has(ref.name)) return;
      const start = before.pop()!;
      const reused = tracker.reuse(start, ref.node.toTree(), ...NO_STREAM);
      assert.equal(tracker.hash(reused), tracker.hash(context), ref.name);
      assert.equal(
        reused.depth,
        ref.name === 'BlockHeader' ? start.depth + 1 : start.depth,
        ref.name,
      );
      seen.add(ref.name);
    },
  });
  assert.deepEqual(seen, reusable);
  assert.equal(context.depth, 0, source);
}
