import { type Input, Tree, TreeBuffer, TreeFragment } from '@lezer/common';
import { LRParser } from '@lezer/lr';

import { parser as generated } from './parser.ts';
import { reuseEnd, reuseStart } from './statement.ts';
import { MAX_BLOCK_DEPTH } from './tokens.ts';

// Incremental parses reuse nodes of the old tree only where a fresh parse would build the same.
// Lezer checks how far tokens looked ahead, but loses that on a node a comment follows and on
// nodes built around reused ones, it does not check how far tokens looked behind (the statement
// scan for line-start CASE / WHEN / ELSE goes back to the statement start), and it reuses nodes
// that hold syntax errors, whose recovery depended on what was around them. So reuse stops at the
// statement before a change (reuseEnd), restarts only behind the next line after it that ends a
// statement (reuseStart), and skips every node that holds an error node. The grammar and the block context cover how nodes are reused (abap.grammar,
// blockContext in tokens.ts).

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

// The scans read a few lines around a change, character by character: one `read` fetches them.
const WINDOW = 512;

/** Reads the input at absolute positions within `[from, to)`, from a window around the last read. */
function charsOf(input: Input, from = 0, to = input.length) {
  let start = from;
  let text = '';
  return {
    peek(pos: number) {
      if (pos < from || pos >= to) return -1;
      if (pos < start || pos >= start + text.length) {
        start = Math.max(from, pos - WINDOW / 2);
        text = input.read(start, Math.min(to, start + WINDOW));
      }
      return text.charCodeAt(pos - start);
    },
  };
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
 * Whether `tree` nests deep enough that a block word in it may have read as a plain word (tokens.ts
 * caps how deep blocks open): its nodes read otherwise at another depth. A block takes at least
 * one tree level. Nodes of shallower trees reused deeper, under hundreds of pasted blocks, are
 * left to the context hash (deepAt in tokens.ts).
 */
const tooDeep = (tree: Tree) => depthOf(tree) > MAX_BLOCK_DEPTH / 2;

/** Reads the single contiguous parse range, or null when gaps between ranges prevent scanning. */
function textForRanges(input: Input, ranges: readonly { from: number; to: number }[]) {
  if (ranges.length > 1) return null;
  const only = ranges[0];
  return charsOf(input, only?.from ?? 0, only?.to ?? input.length);
}

/** The fragments an incremental parse may reuse nodes from. */
function reusable(
  input: Input,
  fragments: readonly TreeFragment[],
  ranges: readonly { from: number; to: number }[],
): TreeFragment[] {
  const text = textForRanges(input, ranges);
  const result: TreeFragment[] = [];
  for (const f of fragments) {
    if (tooDeep(f.tree)) return [];
    let from = f.from;
    if (f.openStart) from = text ? reuseStart(text, f.from, f.to) : f.to;
    let to = f.to;
    if (f.openEnd) to = text ? reuseEnd(text, f.to, from) : from;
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
  return LRParser.prototype.createParse.call(
    this,
    input,
    reusable(input, fragments, ranges),
    ranges,
  );
};
