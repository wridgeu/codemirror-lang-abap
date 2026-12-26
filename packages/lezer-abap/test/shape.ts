import type { ChangedRange, Input, Tree } from '@lezer/common';

/** Every node of `tree` with its range: unlike `toString()`, two trees match only at the same offsets. */
export function shape(tree: Tree): string {
  const out: string[] = [];
  tree.iterate({
    enter(node) {
      out.push(`${node.name}@${node.from}-${node.to}`);
    },
    leave() {
      out.push(')');
    },
  });
  return out.join(' ');
}

/** Reads `text` a line at a time, as CodeMirror's document input does. */
export function lineInput(text: string): Input {
  return {
    length: text.length,
    lineChunks: true,
    chunk(from) {
      const end = text.indexOf('\n', from);
      return end < 0 ? text.slice(from) : text.slice(from, end + 1);
    },
    read: (from, to) => text.slice(from, to),
  };
}

/** A change of a text: `insert` in place of what stands from `from` to `to`. */
export interface Edit {
  from: number;
  to: number;
  insert: string;
}

/** `text` with `edits` made at once (in order, none in another), and the ranges they change. */
export function edited(text: string, edits: readonly Edit[]) {
  let next = '';
  let end = 0;
  const changes = edits.map(({ from, to, insert }): ChangedRange => {
    const fromB = next.length + from - end;
    next += text.slice(end, from) + insert;
    end = to;
    return { fromA: from, toA: to, fromB, toB: next.length };
  });
  return { text: next + text.slice(end), changes };
}
