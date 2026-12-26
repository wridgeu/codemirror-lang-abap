import assert from 'node:assert/strict';
import { it } from 'node:test';

import { type SyntaxNode, type Tree, TreeFragment } from '@lezer/common';
import type { ContextTracker, InputStream, Stack } from '@lezer/lr';

import {
  type Block,
  type Context,
  MAX_BLOCK_DEPTH,
  blockContext,
  goesOnBlock,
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

/** Where the blocks around a statement start, from the innermost one out. */
const startsOf = ({ from, parent }: Block): number[] => (parent ? [from, ...startsOf(parent)] : []);

/** Where the blocks around `pos` start in the tree, from the innermost one out, with their names. */
function blocksAt(tree: Tree, pos: number) {
  const blocks: [from: number, name: string][] = [];
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent) {
    if (isBlock(node.name) && node.from < pos) blocks.push([node.from, node.name]);
  }
  return blocks;
}

it('knows the blocks around each statement', () => {
  // Statements read by the blocks around them: with a block the context does not open and close,
  // an incremental parse could reuse one from outside the block inside it.
  const met = new Set<string>();
  for (const { text } of treeFiles.flatMap(({ tests }) => tests)) {
    const around = new Map<number, number[]>();
    const tree = watching({
      shift(context, term, ...at) {
        const next = tracker.shift(context, term, ...at);
        // Blanks and comments leave the context as it is; error recovery adds tokens at the end.
        if (context.last === 'start' && next !== context && at[2] < text.length) {
          around.set(at[2], startsOf(context.block));
        }
        return next;
      },
    }).parse(text);
    for (const [pos, starts] of around) {
      const blocks = blocksAt(tree, pos);
      const expected = blocks.map(([from]) => from);
      assert.deepEqual(starts, expected, `${pos} of ${text}`);
      for (const [, name] of blocks) met.add(name);
    }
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
  // The order of the blocks around does not count, except for the innermost loop, which takes AT or
  // does not.
  const [a, b] = ['IF a.', 'TRY.'];
  assert.equal(inside(loop, a, b, 'DO.'), inside(b, a, loop, 'DO.'));
  assert.notEqual(inside(select, loop, 'DO.'), inside(loop, select, 'DO.'));
});

it('has a bit for each word that goes on a block', () => {
  const words = Object.values(terms).filter((term) => goesOnBlock(term));
  // MODULE, which goesOnBlock leaves out, has one too. A 33rd word would share that of the first.
  assert.ok(words.length > 20 && words.length + 1 <= 32, `${words.length} words and MODULE`);
});

it('has one hash for each opener, depth, innermost loop and set of blocks around', () => {
  // The tracker reads the word for its table entry: any keyword will do.
  const word = 'if.';
  const peek = (offset: number) => word.codePointAt(offset) ?? -1;
  const input = { pos: 0, peek, reset: () => input } as unknown as InputStream;
  const stack = { pos: 2, parser } as unknown as Stack;
  const openers = Object.values(terms).filter((term) => opensBlock(term));
  // The tokens of a macro body or native SQL read by the ones before them: their hash fits no node.
  const opaque = new Set<number>([terms.DEFINE, terms.EXEC]);
  const hashes = new Map<string, number>();
  const nests = [tracker.start];
  for (const nest of nests) {
    for (const opener of openers) {
      const header = tracker.shift(nest, opener, stack, input, 0);
      const inner = tracker.shift(header, terms.implicitPeriod, stack, input, 0);
      const hash = tracker.hash(inner);
      assert.equal(Number.isNaN(hash), opaque.has(opener));
      if (opaque.has(opener)) continue;
      const { takesAt, mask, depth } = inner.block;
      const key = `${opener} ${depth} ${takesAt} ${mask}`;
      if (hashes.has(key)) assert.equal(hash, hashes.get(key));
      else if (depth < 3) nests.push(inner);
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
