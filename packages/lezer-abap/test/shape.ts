import type { Tree } from '@lezer/common';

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
