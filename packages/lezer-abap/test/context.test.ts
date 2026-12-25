import assert from 'node:assert/strict';
import { it } from 'node:test';

import { TreeFragment } from '@lezer/common';
import { ContextTracker } from '@lezer/lr';

import { type Context, MAX_BLOCK_DEPTH, blockContext } from '../src/context.ts';
import { parser } from '../src/index.ts';
import * as terms from '../src/parser.terms.ts';
import { treeFiles } from './tree-tests.ts';

// The declarations of ContextTracker hide the spec it keeps.
const tracker = blockContext as unknown as Required<
  ConstructorParameters<typeof ContextTracker<Context>>[0]
>;
type Step = typeof tracker.shift;

/** The parser with `shift` and `reduce` in place of the block context's own; tiny nodes are trees. */
const watching = (steps: { shift?: Step; reduce?: Step }) =>
  parser.configure({
    contextTracker: new ContextTracker({ ...tracker, ...steps }),
    bufferLength: 8,
  });

// BEGIN OF ... END OF (StructBlock) holds no statements: the block context leaves it out.
const isBlock = (name: string) =>
  /^[A-Z]\w*(?:Block|Branch)$/u.test(name) && name !== 'StructBlock';

it('opens a block on each opener and closes it with its node', () => {
  // Statements read by the blocks around them: a block the context does not open and close would
  // let an incremental parse reuse one from outside the block inside it.
  const met = new Set<string>();
  const checking = watching({
    reduce(context, term, stack, input) {
      const next = tracker.reduce(context, term, stack, input);
      const name = parser.nodeSet.types[term]?.name ?? '';
      assert.equal(next.block, isBlock(name) ? context.block.parent : context.block, name);
      met.add(name);
      return next;
    },
  });
  // Error recovery may leave blocks open: only trees without errors are checked.
  for (const { text, expected } of treeFiles.flatMap(({ tests }) => tests)) {
    if (!expected.includes('⚠')) checking.parse(text);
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
    shift(context, term, stack, input) {
      if (context.last === 'start') hashes.set(input.pos, tracker.hash(context));
      return tracker.shift(context, term, stack, input);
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
