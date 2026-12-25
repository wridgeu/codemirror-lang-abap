import assert from 'node:assert/strict';
import { it } from 'node:test';

import { TreeFragment } from '@lezer/common';
import type { ContextTracker, InputStream, Stack } from '@lezer/lr';

import {
  type Block,
  type Context,
  MAX_BLOCK_DEPTH,
  blockContext,
  opensBlock,
} from '../src/context.ts';
import { parser } from '../src/index.ts';
import * as terms from '../src/parser.terms.ts';
import { treeFiles } from './tree-tests.ts';

/** What a ContextTracker keeps, but does not declare: its steps also take the token's position. */
type Step = (context: Context, term: number, ...at: [Stack, InputStream, number]) => Context;
interface Tracker {
  start: Context;
  shift: Step;
  reduce: Step;
  hash: (context: Context) => number;
}
const tracker = blockContext as unknown as Tracker;

/** The parser with `shift` and `reduce` in place of the block context's own; tiny nodes are trees. */
const watching = (steps: { shift?: Step; reduce?: Step }) =>
  parser.configure({
    // Not a new ContextTracker, which would wrap the steps once more and lose the position.
    contextTracker: { ...tracker, ...steps } as unknown as ContextTracker<Context>,
    bufferLength: 8,
  });

// BEGIN OF ... END OF (StructBlock) holds no statements: the block context leaves it out.
const isBlock = (name: string) =>
  /^[A-Z]\w*(?:Block|Branch)$/u.test(name) && name !== 'StructBlock';

it('opens a block on each opener and closes it with its node', () => {
  // Statements read by the blocks around them: a block the context does not open and close would
  // let an incremental parse reuse one from outside the block inside it.
  const starts = new WeakMap<Block, number>();
  const closed = new Set<string>();
  const checking = watching({
    shift(context, term, ...at) {
      const next = tracker.shift(context, term, ...at);
      if (next.block !== context.block) starts.set(next.block, at[2]);
      return next;
    },
    reduce(context, term, ...at) {
      const next = tracker.reduce(context, term, ...at);
      if (next.block === context.block) return next;
      assert.equal(next.block, context.block.parent);
      closed.add(`${parser.nodeSet.types[term]!.name} at ${starts.get(context.block)}`);
      return next;
    },
  });
  const met = new Set<string>();
  for (const { text } of treeFiles.flatMap(({ tests }) => tests)) {
    closed.clear();
    const tree = checking.parse(text);
    tree.iterate({
      enter({ name, from }) {
        if (!isBlock(name)) return;
        assert.ok(closed.has(`${name} at ${from}`), `${name} at ${from} of ${text}`);
        met.add(name);
      },
    });
  }
  const blocks = Object.keys(terms).filter(isBlock);
  assert.ok(blocks.length >= 30, `${blocks.length} blocks and branches`);
  assert.deepEqual(
    blocks.filter((name) => !met.has(name)),
    [],
  );
});

it('opens blocks down to the depth limit and reads the words below it as plain ones', () => {
  for (const [count, blocks] of [
    [MAX_BLOCK_DEPTH, MAX_BLOCK_DEPTH],
    [MAX_BLOCK_DEPTH + 1, MAX_BLOCK_DEPTH],
  ] as const) {
    const names: string[] = [];
    parser.parse('DO. '.repeat(count)).iterate({ enter: ({ name }) => void names.push(name) });
    assert.equal(names.filter((name) => name === 'DoBlock').length, blocks);
    assert.equal(names.filter((name) => name === 'Statement').length, count - blocks);
  }
});

/** The hash of the context at each statement start that a parse of `text` reads. */
function statementHashes(text: string, fragments: readonly TreeFragment[] = []) {
  const hashes = new Map<number, number>();
  const tree = watching({
    shift(context, term, ...at) {
      if (context.last === 'start') hashes.set(at[2], tracker.hash(context));
      return tracker.shift(context, term, ...at);
    },
  }).parse(text, fragments);
  return { tree, hashes };
}

/** The hash at the start of a statement in an IF inside the blocks of `headers`. */
const inside = (...headers: string[]) =>
  [...statementHashes(`${headers.join(' ')} IF a. x.`).hashes.values()].at(-1);

it('tells apart the blocks a statement reads by', () => {
  const loop = 'LOOP AT t INTO s.';
  const select = 'SELECT * FROM t INTO s.';
  const hashes = [[], [loop], [select], ['FORM f.'], ['TRY.'], ['CASE a. WHEN b.']];
  const all = hashes.map((headers) => inside(...headers));
  assert.equal(new Set(all).size, all.length);
  assert.ok(!all.includes(0), '0 stands for no hash');
  // The innermost loop decides whether AT starts a control level.
  const withLoop = 'WITH +c AS ( SELECT a FROM t ) SELECT * FROM +c INTO s.';
  assert.equal(inside(withLoop), inside(select));
  assert.equal(inside(select, loop, 'DO.'), inside(loop, loop, 'DO.'));
  assert.equal(inside(loop, select, 'DO.'), inside(select, select, 'DO.'));
});

it('has one hash for each opener, innermost loop and set of blocks around', () => {
  // A token without a length, as error recovery inserts it: no text is read.
  const input = { pos: 0, reset: () => input } as unknown as InputStream;
  const stack = { pos: 0, parser } as unknown as Stack;
  const openers = Object.values(terms).filter((term) => opensBlock(term));
  // The tokens of a macro body or native SQL read by the ones before them: their hash fits no node.
  const opaque = new Set<number>([terms.DEFINE, terms.EXEC]);
  const hashes = new Map<string, number>();
  const nests = [tracker.start];
  for (const nest of nests) {
    for (const opener of openers) {
      const inner = tracker.shift(nest, opener, stack, input, 0);
      const hash = tracker.hash(inner);
      assert.equal(Number.isNaN(hash), opaque.has(opener));
      if (opaque.has(opener)) continue;
      const key = `${opener} ${inner.block.loop} ${inner.block.mask}`;
      if (hashes.has(key)) assert.equal(hash, hashes.get(key));
      else nests.push(inner);
      hashes.set(key, hash);
    }
  }
  assert.equal(new Set(hashes.values()).size, hashes.size);
});

/** A method with every kind of block a statement in it reads by. */
const method = (i: number) => `  METHOD m${i}.
    TRY.
      LOOP AT t INTO s.
        AT NEW a. x = ${i}. ENDAT.
        IF a = ${i}.
          IF b = ${i}.
            y = |{ a }|. " note
          ELSE.
            z = 1.
          ENDIF.
        ENDIF.
      ENDLOOP.
      CASE a.
        WHEN ${i}.
          SELECT a FROM t INTO s. w = 1. ENDSELECT.
      ENDCASE.
    CATCH cx_root.
    ENDTRY.
  ENDMETHOD.
`;

it('reads the statements around reused nodes in the same context as a fresh parse', () => {
  const text = `CLASS c IMPLEMENTATION.\n${[1, 2, 3].map(method).join('')}ENDCLASS.\n`;
  const old = statementHashes(text).tree;
  let read = 0;
  let statements = 0;
  for (const { index: at } of text.matchAll(/ /gu)) {
    const next = `${text.slice(0, at)} ${text.slice(at)}`;
    const change = { fromA: at, toA: at, fromB: at, toB: at + 1 };
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old), [change]);
    const { hashes } = statementHashes(next, fragments);
    const fresh = statementHashes(next).hashes;
    for (const [pos, hash] of hashes) assert.equal(hash, fresh.get(pos), `${at}: ${pos}`);
    read += hashes.size;
    statements += fresh.size;
  }
  assert.ok(read < statements / 2, `${read} of ${statements} statements read again`);
});
