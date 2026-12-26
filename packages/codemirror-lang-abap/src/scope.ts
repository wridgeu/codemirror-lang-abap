// The scopes a name is looked up in: those of the procedure, the class and the code outside them
// around a position, and of the classes that class inherits from. resolve.ts looks names up.
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

import { openBlock } from './blocks.ts';
import {
  blockName,
  type ClassInfo,
  declare,
  DeclarationReader,
  emptyScope,
  NAMESPACES,
  type Scope,
} from './declarations.ts';
import { kept } from './kept.ts';
import { DEFINITIONS, PROCEDURES } from './nodes.ts';

// Scopes per syntax tree, by the start of their block, the global one by none.
const scopesByTree = new WeakMap<Tree, Map<number | undefined, Scope>>();
// What blocks declare inside them, and what top-level nodes give the global scope, by the node's
// own tree: an incremental parse keeps the trees of the blocks an edit does not touch, with the
// same text. Their positions count from the node, so a block an edit moves keeps them too.
const scopesByBlock = new WeakMap<Tree, Scope>();
const globalsByBlock = new WeakMap<Tree, Scope>();

/** The scope of the block at `from`, by `read` the first time it is asked for in a syntax tree. */
const keptScope = (tree: Tree, from: number | undefined, read: () => Scope): Scope =>
  kept(
    kept(scopesByTree, tree, () => new Map()),
    from,
    read,
  );

/** What `read` gives for `node`, kept by its tree if it has its own: small nodes share a buffer. */
function keptPart(
  parts: WeakMap<Tree, Scope>,
  node: SyntaxNode,
  doc: Text,
  read: (reader: DeclarationReader) => void,
): Scope {
  const make = (): Scope => {
    const reader = new DeclarationReader(doc, node.from);
    read(reader);
    return reader.scope;
  };
  return node.tree ? kept(parts, node.tree, make) : make();
}

/** What the top-level node `node` gives the global scope, positions counted from its start. */
export const globalPart = (node: SyntaxNode, doc: Text): Scope =>
  keptPart(globalsByBlock, node, doc, (reader) => reader.read(node));

const blockScope = (block: SyntaxNode, doc: Text): Scope =>
  keptPart(scopesByBlock, block, doc, (reader) => reader.readInside(block));

/** Adds what the top-level node at `start` gives the global scope. */
function addPart(scope: Scope, part: Scope, start: number): void {
  for (const namespace of NAMESPACES) {
    for (const declaration of part.declared[namespace].values()) {
      const { definition } = declaration;
      declare(scope.declared[namespace], {
        ...declaration,
        at: start + declaration.at,
        from: start + declaration.from,
        definition: definition && { ...definition, from: start + definition.from },
      });
    }
  }
}

/** What the code outside procedures and definitions declares, with their names. */
const globalScope = (tree: Tree, doc: Text): Scope =>
  keptScope(tree, undefined, () => {
    const scope = emptyScope();
    for (let node = tree.topNode.firstChild; node; node = node.nextSibling)
      addPart(scope, globalPart(node, doc), node.from);
    return scope;
  });

/** What a procedure or a class or interface definition declares for the code in it. */
export const scopeOf = (tree: Tree, block: SyntaxNode, doc: Text): Scope =>
  keptScope(tree, block.from, () => blockScope(block, doc));

/** Whether the scope of `block` is kept for `tree`: tests read what a lookup computed with it. */
export const scopeKept = (tree: Tree, block: SyntaxNode): boolean =>
  scopesByTree.get(tree)?.has(block.from) === true;

/** Where a name is looked up: the scopes around a position and the class it is in. */
export interface Place {
  tree: Tree;
  doc: Text;
  global: Scope;
  /** The enclosing procedure: its scope, the start of its block and its name, lower-cased. */
  local?: { scope: Scope; from: number; name: string } | undefined;
  /** The enclosing class or interface. */
  owner?: ClassInfo | undefined;
  /** Where names are looked up from: a procedure's own names count from their declaration on. */
  pos: number;
}

/** The scopes and class around `pos`. */
export function placeAt(tree: Tree, pos: number, doc: Text): Place {
  const place: Place = { tree, doc, global: globalScope(tree, doc), pos };
  const innermost = openBlock(tree.resolveInner(pos), pos);
  for (let node: SyntaxNode | null = innermost; node; node = node.parent) {
    if (PROCEDURES.has(node.name))
      place.local ??= {
        scope: scopeOf(tree, node, doc),
        from: node.from,
        name: blockName(node, doc).toLowerCase(),
      };
    if (DEFINITIONS.has(node.name))
      place.owner = definitionOf(place, blockName(node, doc).toLowerCase());
  }
  return place;
}

/** The place in the definition of `owner` outside procedures, or without it outside all blocks. */
export const outside = (place: Place, owner?: ClassInfo): Place => ({
  ...place,
  local: undefined,
  owner,
});

/** The class or interface `key` (lower case) as the document defines it. */
export const definitionOf = (place: Place, key: string | undefined): ClassInfo | undefined =>
  place.global.declared.class.get(key!)?.definition;

/** A class with the classes it inherits from, as far as the document defines them. */
export function lineage(place: Place, key: string | undefined): ClassInfo[] {
  const chain = new Set<ClassInfo>();
  let info = definitionOf(place, key);
  while (info && !chain.has(info)) {
    chain.add(info);
    info = definitionOf(place, info.parent);
  }
  return [...chain];
}

/** What a class or interface declares. */
export const classScope = ({ tree, doc }: Place, { from }: ClassInfo): Scope =>
  keptScope(tree, from, () => {
    let block = tree.resolve(from, 1);
    while (!DEFINITIONS.has(block.name)) block = block.parent!;
    return blockScope(block, doc);
  });
