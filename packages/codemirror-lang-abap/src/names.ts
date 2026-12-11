// Names in the syntax tree and their scopes, for occurrence highlighting and hover: a name
// declared inside a procedure (method, form, function module, dialog module) is local to it,
// any other is global and hidden in procedures that declare their own.
import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

const PROCEDURES = new Set(['MethodBlock', 'FormBlock', 'FunctionBlock', 'ModuleBlock']);
// Tokens that are names; keywords, literals and comments never are.
const NAMES = new Set(['Identifier', 'VariableDefinition', 'FieldSymbol']);
// Keywords whose following name is declared: `METHODS run`, `CLASS-METHODS create`.
const DECLARING = new Set(['methods', 'class-methods', 'events', 'class-events']);

/** A node's text in lower case: ABAP names ignore case. */
const textOf = (state: EditorState, node: { from: number; to: number }) =>
  state.doc.sliceString(node.from, node.to).toLowerCase();

/** The name token at `pos` (before or after it), if any. */
export function nameAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [-1, 1] as const) {
    const node = tree.resolveInner(pos, side);
    if (NAMES.has(node.name)) return node;
  }
  return null;
}

/** The procedure around `pos`, if any. */
function procedureAt(tree: Tree, pos: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    if (PROCEDURES.has(node.name) && node.from < pos && pos <= node.to) return node;
  }
  return null;
}

/** Whether TYPE or LIKE follows `node`: `x TYPE i`, `<fs> LIKE LINE OF t`. */
function typed(state: EditorState, node: SyntaxNode): boolean {
  const next = node.nextSibling;
  return next?.name === 'Keyword' && /^(?:type|like)$/u.test(textOf(state, next));
}

/** Whether the keyword before `node` declares it: `METHODS run`, `FORM f`, `BEGIN OF ty`. */
function named(state: EditorState, node: SyntaxNode): boolean {
  let prev = node.prevSibling;
  if (prev?.name === ':') prev = prev.prevSibling;
  if (!prev) return false;
  if (prev.name === 'Keyword' && DECLARING.has(textOf(state, prev))) return true;
  // FORM name and CLASS name in the block header, TYPES BEGIN OF name.
  return prev.name === 'FORM' || prev.name === 'CLASS' || prev.prevSibling?.name === 'BEGIN';
}

/** Whether `node` is a name token that declares its name. */
function isDeclaration(state: EditorState, node: SyntaxNode): boolean {
  if (node.name === 'VariableDefinition') return true;
  if (node.name === 'FieldSymbol' && node.parent?.name === 'InlineDeclaration') return true;
  return NAMES.has(node.name) && (typed(state, node) || named(state, node));
}

/** The name nodes in `scope` named `name` (lower case) that `match` accepts, in document order. */
function find(
  state: EditorState,
  scope: SyntaxNode,
  name: string,
  match: (node: SyntaxNode) => boolean,
): SyntaxNode[] {
  const found: SyntaxNode[] = [];
  scope.cursor().iterate((ref) => {
    if (NAMES.has(ref.name) && textOf(state, ref) === name && match(ref.node)) {
      found.push(ref.node);
    }
  });
  return found;
}

/** Whether `proc` declares `name` itself: in its body or as a FORM parameter, not as its name. */
function declaresLocally(state: EditorState, proc: SyntaxNode, name: string): boolean {
  const local = (n: SyntaxNode) => n.prevSibling?.name !== 'FORM' && isDeclaration(state, n);
  return find(state, proc, name, local).length > 0;
}

/** A test whether a node lies in a procedure that declares `name` itself (memoized per procedure). */
function hiddenIn(state: EditorState, name: string): (node: SyntaxNode) => boolean {
  const memo = new Map<number, boolean>();
  return (node) => {
    const proc = procedureAt(syntaxTree(state), node.to);
    if (!proc) return false;
    let hidden = memo.get(proc.from);
    if (hidden === undefined) memo.set(proc.from, (hidden = declaresLocally(state, proc, name)));
    return hidden;
  };
}

/** The scope `node`'s name belongs to: the procedure declaring it, or the whole document. */
function scopeOf(state: EditorState, node: SyntaxNode): SyntaxNode {
  const proc = procedureAt(syntaxTree(state), node.to);
  return proc && declaresLocally(state, proc, textOf(state, node))
    ? proc
    : syntaxTree(state).topNode;
}

/** Every occurrence of the name `node` refers to, in its scope (including `node`). */
export function occurrences(state: EditorState, node: SyntaxNode): SyntaxNode[] {
  const scope = scopeOf(state, node);
  const name = textOf(state, node);
  if (scope.name !== 'Program') return find(state, scope, name, () => true);
  const hidden = hiddenIn(state, name);
  return find(state, scope, name, (n) => !hidden(n));
}

/** The declaration of the name `node` refers to, if the document has it. */
export function declarationOf(state: EditorState, node: SyntaxNode): SyntaxNode | null {
  const scope = scopeOf(state, node);
  const name = textOf(state, node);
  const hidden = scope.name === 'Program' ? hiddenIn(state, name) : () => false;
  return find(state, scope, name, (n) => isDeclaration(state, n) && !hidden(n))[0] ?? null;
}
