import { type Tree, TreeFragment } from '@lezer/common';
import { LRParser } from '@lezer/lr';

import { parser as generated } from './parser.ts';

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

/**
 * The part of the fragment that an incremental parse may reuse nodes from: those that a fresh parse
 * would build the same. A token reads by the ones before it, which the context hash covers
 * (context.ts), and by the text after it in its statement.
 */
function trimmed({ from, to, tree, offset, openStart, openEnd }: TreeFragment) {
  const end = openEnd ? periodBefore(tree, to + offset, from + offset) - offset : to;
  return new TreeFragment(from, end, tree, offset, openStart, openEnd);
}

/**
 * The Lezer ABAP parser, with `@lezer/highlight` style tags attached and ABAP-aware incremental
 * reuse boundaries. Copies created via `parser.configure(...)` preserve this behavior.
 */
export const parser: LRParser = generated;
// An own property, so copies made by `parser.configure` keep it.
parser.createParse = function (this: LRParser, input, fragments, ranges) {
  return LRParser.prototype.createParse.call(this, input, fragments.map(trimmed), ranges);
};
