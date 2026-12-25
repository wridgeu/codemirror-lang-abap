import { type PartialParse, Tree, TreeBuffer, TreeFragment } from '@lezer/common';
import { LRParser } from '@lezer/lr';

import { MAX_BLOCK_DEPTH } from './context.ts';
import { parser as generated } from './parser.ts';

// Incremental parses reuse nodes of the old tree only where a fresh parse would build the same. A
// token reads by the ones before it, which the context hash covers (context.ts), and by the text
// after it, how far Lezer keeps on the nodes. That leaves three cases, one part of this file each:
// nodes that hold a syntax error, nodes that lost how far they looked ahead, and the nodes around
// an error while Lezer recovers from it.

/** Whether `node` is an error node, or a buffer with one: its entries are type, start, end, index. */
const hasError = (node: Tree | TreeBuffer) =>
  node instanceof Tree
    ? node.type.isError
    : node.buffer.some((type, i) => i % 4 === 0 && node.set.types[type]!.isError);

// Memos: trees are immutable, and reused nodes keep their entry.
const depths = new WeakMap<Tree | TreeBuffer, number>();
const copies = new WeakMap<Tree, Tree>();

/** How deep nodes nest in `node`, or Infinity if it holds an error node. */
function depthOf(node: Tree | TreeBuffer): number {
  let depth = depths.get(node);
  if (depth === undefined) {
    depth = hasError(node) ? Infinity : 0;
    if (node instanceof Tree) {
      for (const child of node.children) depth = Math.max(depth, depthOf(child) + 1);
    }
    depths.set(node, depth);
  }
  return depth;
}

/**
 * `tree` with a copy in place of each node that no parse may reuse. The copy has no context hash,
 * so it fits no context, and Lezer goes on to the nodes in it. These nodes are
 * - the ones that hold an error node: how Lezer recovered depended on what was around them
 * - the ones that nest so deep that a block word in them may have read as a plain word, as blocks
 *   open only down to MAX_BLOCK_DEPTH: they read otherwise at another depth. A block takes at least
 *   one tree level. Shallower nodes under hundreds of pasted blocks are left to the context hash
 *   (hashOfDepth in context.ts).
 */
function reusable(tree: Tree): Tree {
  if (depthOf(tree) <= MAX_BLOCK_DEPTH / 2) return tree;
  let copy = copies.get(tree);
  if (!copy) {
    const children = tree.children.map((child) =>
      child instanceof Tree ? reusable(child) : child,
    );
    copy = new Tree(tree.type, children, tree.positions, tree.length);
    copies.set(tree, copy);
  }
  return copy;
}

/**
 * The end of the last period token of `tree` up to `pos`, or `min` when there is none behind it. A
 * token looks ahead only within its statement, so the nodes up to there have not seen what follows
 * `pos`. (Lezer keeps how far a token looked ahead on its node, but not when a comment follows it:
 * Stack.storeNode puts the comment before the record. Reused nodes lose theirs in Stack.useNode.)
 */
function periodBefore(tree: Tree, pos: number, min: number) {
  const cursor = tree.cursorAt(pos);
  cursor.childBefore(pos);
  do {
    if (cursor.name === '.' && cursor.to <= pos) return cursor.to;
  } while (cursor.prev() && cursor.to > min);
  return min;
}

/** The part of the fragment that an incremental parse may reuse nodes from. */
function trimmed({ from, to, tree, offset, openStart, openEnd }: TreeFragment) {
  const end = openEnd ? periodBefore(tree, to + offset, from + offset) - offset : to;
  return new TreeFragment(from, end, reusable(tree), offset, openStart, openEnd);
}

/**
 * The Lezer ABAP parser, with `@lezer/highlight` style tags attached and ABAP-aware incremental
 * reuse boundaries. Copies created via `parser.configure(...)` preserve this behavior.
 */
export const parser: LRParser = generated;
// An own property, so copies made by `parser.configure` keep it.
parser.createParse = function (this: LRParser, input, fragments, ranges) {
  const parse = LRParser.prototype.createParse.call(this, input, fragments.map(trimmed), ranges);
  if (fragments.length) recoverAsFresh(parse);
  return parse;
};

/** What Lezer's parse keeps, but does not declare. */
interface LezerParse extends PartialParse {
  /** Not 0 while the parse recovers from a syntax error. */
  recovering?: number;
  /** The nodes to reuse, or null. */
  fragments?: unknown;
}

/**
 * Lets `parse` reuse no nodes while it recovers from a syntax error: Lezer tries several ways to go
 * on for five steps and keeps the best one. A reused node is one step, so an incremental parse
 * would decide elsewhere than a fresh one, which steps token by token.
 */
function recoverAsFresh(parse: LezerParse) {
  const { fragments } = parse;
  Object.defineProperty(parse, 'fragments', {
    get: () => (parse.recovering ? null : fragments),
  });
}
