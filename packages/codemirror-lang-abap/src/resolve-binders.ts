import type { Completion } from '@codemirror/autocomplete';
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

import { CONSTRUCTORS, NAME_TOKENS, nameFrom } from './nodes.ts';
import {
  afterOperand,
  chainOf,
  constructed,
  isTableIndex,
  isWord,
  lowerText,
  operandEnd,
  type Typing,
} from './scope.ts';
import { nextOf } from './siblings.ts';

export interface BinderSource {
  typing: Typing;
  resolveAt: number;
}

export interface BinderEntry {
  at: number;
  visibleFrom: number;
  label: string;
  source?: BinderSource | undefined;
  /** Row source retained on a `FOR GROUPS g OF wa IN src` binder for `FOR m IN GROUP g`. */
  groupRow?: BinderSource | undefined;
}

export interface GroupBinders {
  byName: Map<string, BinderEntry[]>;
  declarations: Set<number>;
}

type LetState =
  | { kind: 'outside' }
  | { kind: 'awaitingBinding' }
  | { kind: 'inBinding'; node: SyntaxNode; source: BinderSource | undefined };

interface BinderIndexScan {
  tree: Tree;
  group: SyntaxNode;
  doc: Text;
  binders: GroupBinders;
  letState: LetState;
}

const isBinderNode = (node: SyntaxNode | null): node is SyntaxNode =>
  node !== null && (node.name === 'Identifier' || node.name === 'FieldSymbol');

const isLetBinding = (child: SyntaxNode, doc: Text): boolean => {
  if (!isBinderNode(child)) return false;
  const op = nextOf(child);
  return op?.name === 'Operator' && lowerText(op, doc) === '=';
};

const isBinderChainStart = (node: SyntaxNode | null): node is SyntaxNode =>
  node !== null && (NAME_TOKENS.has(node.name) || node.name === 'Self');

/** Whether `node` ends a `LET` binding's RHS expression (`IN`, `)`, or the next `x =`). */
const endsLetRhs = (node: SyntaxNode | null, doc: Text): boolean =>
  node === null || node.name === ')' || isWord(node, 'in', doc) || isLetBinding(node, doc);

/** End position of a `FOR ... IN <src>` source operand (including trailing `[ ... ]`), strictly past `src.to`. */
function endOfForSource(src: SyntaxNode): number {
  let end = operandEnd(src);
  while (isTableIndex(end.nextSibling) && end.nextSibling.from === end.to) end = end.nextSibling;
  return end.to + 1;
}

/** Binary-searches the latest binder for `key` visible at `pos` inside `binders`, or null. */
export function lookupGroupBinder(
  binders: GroupBinders,
  key: string,
  pos: number,
): BinderEntry | null {
  const list = binders.byName.get(key);
  if (!list?.length || list[0]!.visibleFrom > pos) return null;
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid]!.visibleFrom <= pos) lo = mid;
    else hi = mid - 1;
  }
  return list[lo]!;
}

/** Looks up a `FOR GROUPS` binder in the current group or any enclosing `ParenGroup`. */
function findGroupRow(scan: BinderIndexScan, key: string, pos: number): BinderSource | undefined {
  const local = lookupGroupBinder(scan.binders, key, pos);
  if (local) return local.groupRow;
  for (let parent = scan.group.parent; parent; parent = parent.parent) {
    if (parent.name !== 'ParenGroup') continue;
    const hit = lookupGroupBinder(cachedGroupBinders(scan.tree, parent, scan.doc), key, pos);
    if (hit) return hit.groupRow;
  }
  return undefined;
}

/** Typing and visibility start of `FOR target IN [GROUP] src` at `forKw`. */
function forSource(
  forKw: SyntaxNode,
  target: SyntaxNode,
  scan: BinderIndexScan,
): { source?: BinderSource | undefined; fromPos: number } {
  const inKw = nextOf(target);
  if (!isWord(inKw, 'in', scan.doc)) return { fromPos: target.to };
  const src = nextOf(inKw!);
  if (isWord(src, 'group', scan.doc)) {
    const grp = nextOf(src!);
    if (!grp || !isBinderNode(grp)) return { fromPos: target.to };
    return {
      source: findGroupRow(scan, lowerText(grp, scan.doc), forKw.from),
      fromPos: grp.to + 1,
    };
  }
  if (!isBinderChainStart(src)) return { fromPos: target.to };
  const end = operandEnd(src);
  return {
    source: { typing: { like: chainOf(src, end, scan.doc).toLowerCase() }, resolveAt: forKw.from },
    fromPos: endOfForSource(src),
  };
}

/** Typing of `LET x = NEW|CAST|VALUE|CONV|REF ...` when it ends cleanly before `IN`/next binding. */
function letCtorSource(
  nameNode: SyntaxNode,
  keyword: SyntaxNode,
  doc: Text,
): BinderSource | undefined {
  const word = lowerText(keyword, doc);
  if (!CONSTRUCTORS.has(word)) return undefined;
  const target = nextOf(keyword);
  if (!target) return undefined;
  const typing = constructed(word, target, doc, (after) => endsLetRhs(after, doc));
  return typing ? { typing, resolveAt: nameNode.from } : undefined;
}

/** Typing of `LET x = rhs` (constructor or plain operand) when `rhs` ends cleanly before `IN`/next binding. */
function letSource(nameNode: SyntaxNode, doc: Text): BinderSource | undefined {
  const op = nextOf(nameNode);
  const first = op && nextOf(op);
  if (!first) return undefined;
  if (first.name === 'Keyword') return letCtorSource(nameNode, first, doc);
  if (!isBinderChainStart(first)) return undefined;
  const end = operandEnd(first);
  if (!endsLetRhs(afterOperand(end), doc)) return undefined;
  return { typing: { like: chainOf(first, end, doc).toLowerCase() }, resolveAt: nameNode.from };
}

function recordBinder(
  candidate: SyntaxNode | null,
  fromPos: number,
  scan: BinderIndexScan,
  extra?: { source?: BinderSource | undefined; groupRow?: BinderSource | undefined },
): void {
  if (!isBinderNode(candidate)) return;
  scan.binders.declarations.add(candidate.from);
  const label = scan.doc.sliceString(nameFrom(candidate, scan.doc), candidate.to);
  const key = label.toLowerCase();
  let list = scan.binders.byName.get(key);
  if (!list) scan.binders.byName.set(key, (list = []));
  list.push({
    at: candidate.from,
    visibleFrom: fromPos,
    label,
    source: extra?.source,
    groupRow: extra?.groupRow,
  });
}

function recordForBinders(forKw: SyntaxNode, scan: BinderIndexScan): void {
  const first = nextOf(forKw);
  if (!first) return;
  if (isWord(first, 'groups', scan.doc)) {
    const group = nextOf(first);
    if (!group) return;
    const ofKw = nextOf(group);
    const line = isWord(ofKw, 'of', scan.doc) ? nextOf(ofKw!) : null;
    if (!line) {
      recordBinder(group, group.to, scan);
      return;
    }
    const { source, fromPos } = forSource(forKw, line, scan);
    recordBinder(group, fromPos, scan, { groupRow: source });
    recordBinder(line, fromPos, scan, { source });
    return;
  }
  const { source, fromPos } = forSource(forKw, first, scan);
  recordBinder(first, fromPos, scan, { source });
}

function flushIncompleteLet(scan: BinderIndexScan): void {
  if (scan.letState.kind === 'inBinding') {
    scan.binders.declarations.add(scan.letState.node.from);
  }
}

function stepBinderIndexKeyword(child: SyntaxNode, scan: BinderIndexScan): void {
  const word = lowerText(child, scan.doc);
  if (word === 'for') {
    flushIncompleteLet(scan);
    scan.letState = { kind: 'outside' };
    recordForBinders(child, scan);
  } else if (word === 'index') {
    const into = nextOf(child);
    const target = into && isWord(into, 'into', scan.doc) ? nextOf(into) : null;
    if (target) recordBinder(target, target.to, scan);
  } else if (word === 'let') {
    flushIncompleteLet(scan);
    scan.letState = { kind: 'awaitingBinding' };
  } else if (word === 'in' && scan.letState.kind !== 'outside') {
    if (scan.letState.kind === 'inBinding') {
      recordBinder(scan.letState.node, child.from, scan, { source: scan.letState.source });
    }
    scan.letState = { kind: 'outside' };
  }
}

/** Indexes all `FOR`, `INDEX INTO`, and `LET` binders directly inside `group` once. */
function indexGroupBinders(tree: Tree, group: SyntaxNode, doc: Text): GroupBinders {
  const binders: GroupBinders = { byName: new Map(), declarations: new Set() };
  const scan: BinderIndexScan = {
    tree,
    group,
    doc,
    binders,
    letState: { kind: 'outside' },
  };
  for (let child = group.firstChild; child; child = child.nextSibling) {
    if (child.name === 'LineComment' || child.name === 'Pragma') continue;
    if (child.name === 'Keyword') {
      stepBinderIndexKeyword(child, scan);
    } else if (scan.letState.kind !== 'outside' && isLetBinding(child, doc)) {
      if (scan.letState.kind === 'inBinding') {
        recordBinder(scan.letState.node, child.from, scan, { source: scan.letState.source });
      }
      scan.letState = { kind: 'inBinding', node: child, source: letSource(child, doc) };
    }
  }
  // Incomplete `LET x = 1` without `IN` still declares `x` as a binder.
  flushIncompleteLet(scan);
  return binders;
}

const bindersByTree = new WeakMap<Tree, Map<number, GroupBinders>>();

/** Cached binder index for `group` in `tree`, shared across typing, completion, and occurrences. */
export function cachedGroupBinders(tree: Tree, group: SyntaxNode, doc: Text): GroupBinders {
  let byGroup = bindersByTree.get(tree);
  if (!byGroup) bindersByTree.set(tree, (byGroup = new Map()));
  let binders = byGroup.get(group.from);
  if (!binders) byGroup.set(group.from, (binders = indexGroupBinders(tree, group, doc)));
  return binders;
}

/** Innermost enclosing `FOR`/`LET` binder for `key` visible at `pos`, or null. */
export function findExpressionBinder(
  tree: Tree,
  pos: number,
  key: string,
  doc: Text,
): BinderEntry | null {
  for (let group: SyntaxNode | null = tree.resolveInner(pos, -1); group; group = group.parent) {
    if (group.name !== 'ParenGroup') continue;
    const hit = lookupGroupBinder(cachedGroupBinders(tree, group, doc), key, pos);
    if (hit) return hit;
  }
  return null;
}

/** Completion options for `FOR`/`LET` expression binders visible at `pos`, nearest first. */
export function expressionBindersAt(tree: Tree, pos: number, doc: Text): Completion[] {
  const seen = new Set<string>();
  const options: Completion[] = [];
  for (let group: SyntaxNode | null = tree.resolveInner(pos, -1); group; group = group.parent) {
    if (group.name !== 'ParenGroup') continue;
    const binders = cachedGroupBinders(tree, group, doc);
    for (const key of binders.byName.keys()) {
      if (seen.has(key)) continue;
      const entry = lookupGroupBinder(binders, key, pos);
      if (!entry) continue;
      seen.add(key);
      options.push({ label: entry.label, type: 'variable' });
    }
  }
  return options;
}
