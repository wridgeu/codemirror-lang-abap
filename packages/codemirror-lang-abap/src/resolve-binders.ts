// The names FOR, LET and the INIT of REDUCE declare inside an expression's parentheses: `FOR wa IN
// lt INDEX INTO i`, `LET x = 1 y = x IN`, `INIT n = 0 s TYPE string`. Code in the parentheses sees
// each from where it is declared on, the last one of its name first.
import type { Completion } from '@codemirror/autocomplete';
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

import { operandEnd, operandName, operandText } from './chains.ts';
import { kept } from './kept.ts';
import { isWord, lowerText, nextOf, prevOf } from './siblings.ts';
import { operandTyping, typeClause, type Typing } from './typing.ts';

/** A variable FOR, LET or INIT declares. */
export interface Binder {
  /** Its name as written, and lower-cased. */
  label: string;
  key: string;
  /** Where the name starts. */
  at: number;
  /** Where code starts to see it: after the table of a FOR, after the value in a LET or INIT. */
  from: number;
  typing?: Typing | undefined;
  /** Where the names in the typing are looked up from. */
  site: number;
  /** Of `g` in `FOR GROUPS g OF wa IN lt`: `wa`, which the members of `g` are typed like. */
  member?: Binder;
}

// The binders of a group of parentheses, by syntax tree and the group's start.
const bindersByTree = new WeakMap<Tree, Map<number, Binder[]>>();

/** The variables FOR, LET and INIT declare directly in the parentheses `group`, in order. */
export function bindersIn(tree: Tree, group: SyntaxNode, doc: Text): readonly Binder[] {
  const groups = kept(bindersByTree, tree, () => new Map<number, Binder[]>());
  let binders = groups.get(group.from);
  if (!binders) {
    // Kept before it is complete: `FOR m IN GROUP g` looks up the `g` before it.
    groups.set(group.from, (binders = []));
    new BinderReader(tree, doc, binders).read(group);
  }
  return binders;
}

/**
 * The parentheses around `pos`.
 * @yields each, innermost first
 */
function* groupsAround(tree: Tree, pos: number): Generator<SyntaxNode> {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent)
    if (node.name === 'ParenGroup') yield node;
}

/** The FOR, LET or INIT variable `key` (lower case) that code at `pos` sees, if any. */
export function findBinder(tree: Tree, pos: number, key: string, doc: Text): Binder | undefined {
  for (const group of groupsAround(tree, pos)) {
    const seen = bindersIn(tree, group, doc).filter((b) => b.key === key && b.from < pos);
    if (seen.length) return seen.at(-1);
  }
  return undefined;
}

/** The FOR, LET and INIT variables that code at `pos` sees, as completion offers them. */
export const bindersAt = (tree: Tree, pos: number, doc: Text): Completion[] =>
  [...groupsAround(tree, pos)].flatMap((group) =>
    bindersIn(tree, group, doc)
      .filter(({ from }) => from < pos)
      .map(({ label }) => ({ label, type: 'variable' })),
  );

const isName = (node: SyntaxNode | null | undefined): node is SyntaxNode =>
  node?.name === 'Identifier' || node?.name === 'FieldSymbol';

/** Reads the variables of one group of parentheses. */
class BinderReader {
  private readonly tree: Tree;
  private readonly doc: Text;
  private readonly binders: Binder[];

  constructor(tree: Tree, doc: Text, binders: Binder[]) {
    this.tree = tree;
    this.doc = doc;
    this.binders = binders;
  }

  read(group: SyntaxNode): void {
    for (let node = group.firstChild; node; node = nextOf(node)) {
      if (this.is(node, 'for')) this.for(node);
      else if (this.is(node, 'let')) this.helpers(node, 'in');
      else if (this.is(node, 'init')) this.helpers(node, 'for');
      // `INDEX INTO i`: no other INTO stands in an expression's parentheses.
      else if (this.is(node, 'into')) this.add(nextOf(node));
    }
  }

  private is(node: SyntaxNode | null, word: string): boolean {
    return isWord(node, word, this.doc);
  }

  /** Records a variable, seen from the end of its name on unless `seen` says otherwise. */
  private add(name: SyntaxNode | null, seen: Partial<Binder> = {}): Binder | undefined {
    if (!isName(name)) return undefined;
    const label = this.doc.sliceString(name.from, name.to);
    const { from: at, to: from } = name;
    const binder = { label, key: label.toLowerCase(), at, from, site: at, ...seen };
    this.binders.push(binder);
    return binder;
  }

  /** `FOR wa IN lt`, `FOR GROUPS g OF wa IN lt`, `FOR m IN GROUP g`, `FOR i = 1 THEN i + 1 ...`. */
  private for(word: SyntaxNode): void {
    const first = nextOf(word);
    if (!this.is(first, 'groups')) {
      this.add(first, this.source(first));
      return;
    }
    const group = nextOf(first!);
    const of = group && nextOf(group);
    const line = this.is(of, 'of') ? nextOf(of!) : null;
    const source = this.source(line);
    const member = this.add(line, source);
    this.add(group, { ...(source.from && { from: source.from }), ...(member && { member }) });
  }

  /** What `IN lt` or `IN GROUP g` after a FOR variable says of it. */
  private source(name: SyntaxNode | null): Partial<Binder> {
    const into = name && nextOf(name);
    if (!this.is(into, 'in')) return {};
    const first = nextOf(into!);
    if (this.is(first, 'group')) {
      const group = nextOf(first!);
      if (!isName(group)) return {};
      const key = lowerText(group, this.doc);
      const found = findBinder(this.tree, group.from, key, this.doc)?.member;
      return { from: group.to, ...(found && { typing: found.typing, site: found.site }) };
    }
    const table = operandName(first, this.doc);
    if (!table) return {};
    return { from: operandEnd(table).to, typing: { like: operandText(table, this.doc) } };
  }

  /**
   * The variables from LET or INIT at `word` up to the keyword `last`, `LET x = 1 y = x IN` and
   * `INIT x = 0 y TYPE i FOR`: each is seen after its own value or type.
   */
  private helpers(word: SyntaxNode, last: string): void {
    const names: SyntaxNode[] = [];
    let end = nextOf(word);
    for (; end && !this.is(end, last); end = nextOf(end)) if (this.isHelper(end)) names.push(end);
    for (const [i, name] of names.entries()) {
      const next = names[i + 1] ?? end;
      const value = nextOf(name)!;
      this.add(name, {
        // Without the keyword the last one's value is not complete.
        from: next ? prevOf(next)!.to : Infinity,
        typing: typeClause(value, this.doc) ?? operandTyping(nextOf(value), this.doc),
      });
    }
  }

  /** Whether a value or type follows the name `name`: `x = 1`, `x TYPE i`, `x LIKE y`. */
  private isHelper(name: SyntaxNode): boolean {
    const next = nextOf(name);
    if (!next) return false;
    return lowerText(next, this.doc) === '=' || this.is(next, 'type') || this.is(next, 'like');
  }
}
