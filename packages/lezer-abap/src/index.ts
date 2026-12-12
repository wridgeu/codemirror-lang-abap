import { type Input, Tree, TreeBuffer, TreeFragment } from '@lezer/common';
import { LRParser } from '@lezer/lr';

import { parser as generated } from './parser.ts';
import { reuseEnd, reuseStart } from './statement.ts';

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

/** Adds the ranges of the error nodes in `node`, which starts at `pos`, to `out`. */
function addErrors(node: Tree | TreeBuffer, pos: number, out: number[]): void {
  // Stryker disable next-line ConditionalExpression: a memo, walking a clean node finds nothing.
  if (clean.has(node)) return;
  const before = out.length;
  if (node instanceof TreeBuffer) {
    // Buffer entries: type, start, end, end index; type 0 is the error term.
    const b = node.buffer;
    for (let i = 0; i < b.length; i += 4)
      if (b[i] === 0) out.push(pos + b[i + 1]!, pos + b[i + 2]!);
  } else if (node.type.isError) out.push(pos, pos + node.length);
  else {
    for (let i = 0; i < node.children.length; i++) {
      addErrors(node.children[i]!, pos + node.positions[i]!, out);
    }
  }
  // Stryker disable next-line all: the memo above, filling it changes no result.
  if (out.length === before) clean.add(node);
}

/** The fragment's part from `from` to `to`, if any, starting open when it starts after a cut. */
function part(f: TreeFragment, from: number, to: number, out: TreeFragment[]) {
  if (from < to) {
    out.push(
      new TreeFragment(
        from,
        to,
        f.tree,
        f.offset,
        from > f.from || f.openStart,
        to < f.to || f.openEnd,
      ),
    );
  }
}

/** `f` over `range`, without its error nodes (`errors`: ranges in tree positions). */
function splitAtErrors(
  f: TreeFragment,
  range: { from: number; to: number },
  errors: number[],
  out: TreeFragment[],
) {
  let from = range.from;
  for (let i = 0; i < errors.length; i += 2) {
    part(f, from, Math.min(errors[i]! - f.offset, range.to), out);
    from = Math.max(from, errors[i + 1]! - f.offset);
  }
  part(f, from, range.to, out);
}

// The scans read a few lines around a change, character by character: one `read` fetches them.
const WINDOW = 512;

/** Reads the input at absolute positions, from a window of text around the last one read. */
function charsOf(input: Input) {
  let start = 0;
  let text = '';
  return {
    peek(pos: number) {
      if (pos < 0 || pos >= input.length) return -1;
      if (pos < start || pos >= start + text.length) {
        start = Math.max(0, pos - WINDOW / 2);
        text = input.read(start, Math.min(input.length, start + WINDOW));
      }
      return text.charCodeAt(pos - start);
    },
  };
}

/** The fragments an incremental parse may reuse nodes from. */
function reusable(
  input: Input,
  fragments: readonly TreeFragment[],
  ranges: readonly { from: number; to: number }[],
): TreeFragment[] {
  // Gaps between ranges are no ABAP text the scan could read: no reuse after a change there.
  const text = ranges.length > 1 ? null : charsOf(input);
  const result: TreeFragment[] = [];
  for (const f of fragments) {
    const errors: number[] = [];
    addErrors(f.tree, 0, errors);
    let from = f.from;
    if (f.openStart) from = text ? reuseStart(text, f.from, f.to) : f.to;
    let to = f.to;
    if (f.openEnd) to = text ? Math.max(from, reuseEnd(text, f.to)) : from;
    splitAtErrors(f, { from, to }, errors, result);
  }
  return result;
}

/** The ABAP parser. */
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
