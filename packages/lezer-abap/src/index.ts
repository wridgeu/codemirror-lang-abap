import { type PartialParse, Tree, TreeBuffer, TreeFragment } from '@lezer/common';
import { LRParser } from '@lezer/lr';

import { MAX_BLOCK_DEPTH } from './context.ts';
import { parser as generated } from './parser.ts';

// Incremental parses reuse nodes of the old tree only where a fresh parse would build the same. A
// token reads by the ones before it, which the context hash covers (context.ts), and by the text
// after it. Lezer checks how far tokens looked ahead, but loses that on a node a comment follows
// and on nodes built around reused ones, so reuse stops at the last period before a change. Lezer
// also reuses nodes that hold syntax errors, whose recovery depended on what was around them: none
// of those is reused.

/** Trees and buffers known to hold no error node (memo: reused subtrees keep their entry). */
const clean = new WeakSet<Tree | TreeBuffer>();

/**
 * Whether a parse can reuse `node`: Lezer takes trees only, never buffers, and a tree without
 * children is one token or a string template of plain text.
 */
const reusableNode = (node: Tree | TreeBuffer) => node instanceof Tree && node.children.length > 0;

/**
 * Adds the ranges of the error nodes in `node`, which starts at `pos`, to `out`, and to `held`
 * the length of `out` wherever the walk passes a reusable node: the next error then ends a
 * stretch worth a fragment.
 */
function addErrors(node: Tree | TreeBuffer, pos: number, out: number[], held: Set<number>): void {
  // Stryker disable next-line ConditionalExpression: a memo, walking a clean node finds nothing.
  if (clean.has(node)) return;
  const before = out.length;
  if (node instanceof TreeBuffer) {
    // Buffer entries: type, start, end, end index; type 0 is the error term.
    const b = node.buffer;
    for (let i = 0; i < b.length;) {
      if (b[i] === 0) {
        out.push(pos + b[i + 1]!, pos + b[i + 2]!);
        i = b[i + 3]!;
      } else {
        i += 4;
      }
    }
  } else if (node.type.isError) out.push(pos, pos + node.length);
  else {
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i]!;
      const count = out.length;
      addErrors(child, pos + node.positions[i]!, out, held);
      if (out.length === count && reusableNode(child)) held.add(count);
    }
  }
  // Stryker disable next-line all: the memo above, filling it changes no result.
  if (out.length === before) clean.add(node);
}

/** Lezer reuses no node within this many characters of an open fragment end (its `Margin`). */
const MARGIN = 25;

/** A stretch of a fragment, and whether an error node bounds it at its start / end. */
interface Part {
  from: number;
  to: number;
  errorStart: boolean;
  errorEnd: boolean;
}

/**
 * The fragment's part `p`, if any, open at an end that cuts the fragment or meets an error node:
 * also a zero-length one at the fragment's own end (an unfinished statement at the end of the text).
 */
function part(f: TreeFragment, p: Part, out: TreeFragment[]) {
  const { from, to } = p;
  const openStart = p.errorStart || from > f.from || f.openStart;
  const openEnd = p.errorEnd || to < f.to || f.openEnd;
  // A part no longer than its margins has no node to reuse, but costs Lezer two tree lookups:
  // between dense errors (block closers without openers) that made a reparse slower than a parse.
  if (to - from > MARGIN * (Number(openStart) + Number(openEnd))) {
    out.push(new TreeFragment(from, to, f.tree, f.offset, openStart, openEnd));
  }
}

/** Error ranges and reusable-stretch positions cached per immutable Tree. */
interface TreeErrors {
  errors: readonly number[];
  held: ReadonlySet<number>;
}

const treeErrors = new WeakMap<Tree, TreeErrors>();

function errorsOf(tree: Tree): TreeErrors {
  let cached = treeErrors.get(tree);
  if (!cached) {
    const errors: number[] = [];
    const held = new Set<number>();
    addErrors(tree, 0, errors, held);
    // A tree without errors is one stretch.
    if (!errors.length) held.add(0);
    cached = { errors, held };
    treeErrors.set(tree, cached);
  }
  return cached;
}

/** First even index in `errors` whose end is >= `from` (shifted by `offset`). */
function firstErrorFrom(errors: readonly number[], from: number, offset: number): number {
  let lo = 0;
  let hi = errors.length >> 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (errors[mid * 2 + 1]! - offset < from) lo = mid + 1;
    else hi = mid;
  }
  return lo * 2;
}

/**
 * `f` over `range`, without the error nodes of its tree and without the stretches between them
 * that hold no node to reuse. Lezer walks the old tree from the top for every fragment, so
 * thousands of them (unmatched brackets, pasted text that is no ABAP) cost more than a fresh parse.
 */
function splitAtErrors(f: TreeFragment, range: { from: number; to: number }, out: TreeFragment[]) {
  const { errors, held } = errorsOf(f.tree);
  let from = range.from;
  let errorStart = false;
  for (let i = firstErrorFrom(errors, from, f.offset); i < errors.length; i += 2) {
    const start = errors[i]! - f.offset;
    const end = errors[i + 1]! - f.offset;
    if (start >= range.to) {
      if (held.has(i)) {
        part(f, { from, to: range.to, errorStart, errorEnd: start === range.to }, out);
      }
      return;
    }
    if (held.has(i)) part(f, { from, to: start, errorStart, errorEnd: true }, out);
    from = Math.max(from, end);
    errorStart = true;
    if (from >= range.to) return;
  }
  if (held.has(errors.length)) part(f, { from, to: range.to, errorStart, errorEnd: false }, out);
}

const depths = new WeakMap<Tree, number>();

/** How deep trees nest in `tree` (memo: reused subtrees keep their entry). */
function depthOf(tree: Tree): number {
  let depth = depths.get(tree);
  if (depth === undefined) {
    depth = 1;
    for (const child of tree.children)
      if (child instanceof Tree) depth = Math.max(depth, depthOf(child) + 1);
    depths.set(tree, depth);
  }
  return depth;
}

/**
 * Whether `tree` nests deep enough that a block word in it may have read as a plain word (blocks.ts
 * caps how deep blocks open): its nodes read otherwise at another depth. A block takes at least
 * one tree level. Nodes of shallower trees reused deeper, under hundreds of pasted blocks, are
 * left to the context hash (hashOfDepth in context.ts).
 */
const tooDeep = (tree: Tree) => depthOf(tree) > MAX_BLOCK_DEPTH / 2;

/**
 * The end of the last period token of `tree` up to `pos`, or `min` when there is none behind it. A
 * token looks ahead only within its statement, so the nodes up to there have not seen what follows
 * `pos`. (Lezer keeps how far a token looked ahead on its node, but not when a comment follows it:
 * Stack.storeNode puts the comment before the record. Reused nodes lose theirs in Stack.useNode.)
 */
function periodBefore(tree: Tree, pos: number, min: number) {
  const cursor = tree.cursorAt(pos, -1);
  cursor.childBefore(pos);
  do {
    if (cursor.name === '.' && cursor.to <= pos) return cursor.to;
  } while (cursor.prev() && cursor.to > min);
  return min;
}

/** The fragments an incremental parse may reuse nodes from. */
function reusable(fragments: readonly TreeFragment[]): TreeFragment[] {
  const result: TreeFragment[] = [];
  for (const f of fragments) {
    if (tooDeep(f.tree)) return [];
    const { from, offset } = f;
    const to = f.openEnd ? periodBefore(f.tree, f.to + offset, from + offset) - offset : f.to;
    if (from < to) splitAtErrors(f, { from, to }, result);
  }
  return result;
}

/**
 * The Lezer ABAP parser, with `@lezer/highlight` style tags attached and ABAP-aware incremental
 * reuse boundaries. Copies created via `parser.configure(...)` preserve this behavior.
 */
export const parser: LRParser = generated;
// An own property, so copies made by `parser.configure` keep it.
parser.createParse = function (this: LRParser, input, fragments, ranges) {
  const nodes = reusable(fragments);
  const parse = LRParser.prototype.createParse.call(this, input, nodes, ranges);
  if (nodes.length) recoverAsFresh(parse);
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
