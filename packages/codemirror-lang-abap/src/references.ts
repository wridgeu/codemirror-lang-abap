// Which declaration a name in the document refers to, for occurrence highlighting, hover and going
// to it. It reads from the syntax tree what a name stands for where it is written: a declaration,
// the parameter a call names, or the end of a chain of names, which resolve.ts looks up.
import { syntaxTree } from '@codemirror/language';
import type { EditorState, StateCommand, Text } from '@codemirror/state';
import { IterMode, type SyntaxNode, type Tree } from '@lezer/common';

import { DEFINITIONS, KEYWORD, NAME_TOKENS, nameFrom, PROCEDURES, SELECTORS } from './nodes.ts';
import { cachedGroupBinders } from './resolve-binders.ts';
import { isOpenSqlName } from './resolve-sql.ts';
import { type Found, type Kind, parameterIn, resolve, resolvePath } from './resolve.ts';
import {
  CALL,
  chainEnd,
  chainOf,
  chainStart,
  constructorBefore,
  globalPart,
  headerName,
  headerNamespace,
  inDeclaration,
  isWord,
  lowerText,
  methodIn,
  openingName,
  operandEnd,
  partsOf,
  type Place,
  placeAt,
  scopeOf,
} from './scope.ts';
import { nextOf, prevOf } from './siblings.ts';

/** A name token's name, lower-cased: `lv` of `@lv`. */
const nameText = (node: SyntaxNode, doc: Text): string =>
  doc.sliceString(nameFrom(node, doc), node.to).toLowerCase();

/**
 * The name token at `pos` (before or after it), if any, in the ABAP tree: native SQL that
 * abapWithSql parses as SQL is read as ABAP reads it.
 */
export function nameAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [-1, 1] as const) {
    const node = tree.resolve(pos, side);
    if (isName(tree, node, state.doc)) return node;
  }
  return null;
}

/**
 * Whether a token names what the document declares: in native SQL (EXEC SQL) only a host
 * variable (`:lv`, `:ls-comp`), and in Open SQL not unescaped column/table/alias names.
 */
function isName(tree: Tree, node: SyntaxNode, doc: Text): boolean {
  if (!NAME_TOKENS.has(node.name)) return false;
  let block = node.parent;
  while (block?.name === 'ParenGroup') block = block.parent;
  if (block?.name === 'ExecSqlBlock') return chainStart(node).prevSibling?.name === ':';
  return !isOpenSqlName(tree, node, doc);
}

/** What a name stands for: its declaration's start, or a key that undeclared names share. */
type Identity = number | string;

/**
 * What the name `node` stands for: the start of its declaration (its own, on a declaration), or
 * for a name the document does not declare a key it shares with the names that resolve alike.
 */
function identityOf(tree: Tree, node: SyntaxNode, doc: Text): Identity {
  // `END OF s` / `END OF ENUM s` names the structure or enum it closes.
  const name = openingName(node, doc) ?? node;
  if (declares(tree, name, doc)) return name.from;
  const place = placeAt(tree, name.to, doc);
  const call = callOf(tree, name, doc);
  if (call) return argument(place, call)?.at ?? '?(';
  const reference = referenceAt(name, doc);
  if (!reference) return '?';
  const { chain, after, kind } = reference;
  const found = resolvePath(place, after ? [...chain, after] : chain, kind);
  if (found?.at !== undefined) return found.at;
  if (chain.length === 1) return '?';
  // An undeclared member: the same as those of what the chain before it resolves to alike.
  const left = resolve(resolvePath(place, chain.slice(0, -1), kind));
  return `?${left?.typing.ref ?? left?.at ?? ''}${chain.at(-2)}`;
}

/** Whether `name` stands where it is declared, in its procedure, definition or expression. */
function declares(tree: Tree, name: SyntaxNode, doc: Text): boolean {
  if (isExpressionBinder(tree, name, doc)) return true;
  let top = name;
  for (let n = name.parent; n?.parent; n = n.parent) {
    if (PROCEDURES.has(n.name) || (DEFINITIONS.has(n.name) && !isImplementation(n, doc)))
      return scopeOf(tree, n, doc).declaring.has(name.from - n.from);
    top = n;
  }
  return globalPart(top, doc).declaring.has(name.from - top.from);
}

/** Whether a class block is an implementation: it declares no names outside its methods. */
function isImplementation(block: SyntaxNode, doc: Text): boolean {
  const name = headerName(block.firstChild);
  return isWord(name && nextOf(name), 'implementation', doc);
}

/** Whether FOR or LET declares `name` in an expression: `FOR wa IN lt`, `LET x = 1 IN`. */
function isExpressionBinder(tree: Tree, name: SyntaxNode, doc: Text): boolean {
  const group = name.parent;
  return (
    group?.name === 'ParenGroup' && cachedGroupBinders(tree, group, doc).declarations.has(name.from)
  );
}

/**
 * The chain of names and selectors that ends with the name `node`, split at its selectors and
 * lower-cased, calls as `name( )` and table expressions as `name[ ]`: `['lo', '->', 'run']`,
 * `['lcl', '=>', 'create( )', '->', 'run']`, `['lt[ ]', '-', 'comp']`, `['run']` alone. Null when
 * it starts with a selector (e.g. after an empty `tab[]-`).
 */
function chainAt(node: SyntaxNode, doc: Text): string[] | null {
  const first = chainStart(node);
  if (SELECTORS.has(first.name)) return null;
  return partsOf(chainOf(first, node, doc).toLowerCase());
}

/**
 * A call a name is a formal parameter of: `m( p = 1 )`, `lo->m( EXPORTING p = 1 )`, `CALL METHOD
 * lo->m EXPORTING p = 1`, `NEW c( p = 1 )`, `CREATE OBJECT o TYPE c EXPORTING p = 1`, `RAISE
 * EXCEPTION TYPE c EXPORTING p = 1` (the constructor's), `VALUE t( comp = 1 )` (a component of
 * `t`'s line).
 */
interface Call {
  /** The chain the parentheses follow, lower-cased and split: `['lo', '->', 'm']`. */
  callee: string[];
  /**
   * The constructor operator before it (`new`, `value`, `corresponding`), `object` for `CREATE
   * OBJECT o` without TYPE (the class `o` is typed with), '' for a method.
   */
  operator: string;
}

/** A call with the parameter or chain of components a name in it names: `['sub', '-', 'comp']`. */
interface Argument extends Call {
  path: string[];
}

// Constructor operators whose parentheses name components of their type's line.
const COMPONENT_OPERATORS = new Set(['value', 'corresponding']);
// Statements that call a method with their formal parameters outside parentheses.
const CALLING = new Set(['call method', 'call badi', 'raise event']);
// Statements that create an object with them: the class after TYPE, else the variable's.
const CREATING = new Set([
  'create object',
  'raise exception',
  'raise resumable',
  'raise shortdump',
]);
// Condition keywords before a grouped condition `( a = 1 )` that is not a VALUE tuple.
const CONDITION_BEFORE_GROUP = new Set([
  'where',
  'until',
  'while',
  'not',
  'and',
  'or',
  'when',
  'equiv',
]);

/** Whether `node` is a condition keyword/operator word (`WHERE`, `UNTIL`, `AND`, `OR`, `NOT`, ...). */
const isConditionWord = (node: SyntaxNode | null, doc: Text): boolean =>
  node !== null && KEYWORD.test(node.name) && CONDITION_BEFORE_GROUP.has(lowerText(node, doc));

/** The call whose formal parameter (or component) `node` names, before its `=`. */
function callOf(tree: Tree, node: SyntaxNode, doc: Text): Argument | null {
  const first = chainStart(node);
  const end = chainEnd(node);
  const operator = nextOf(end);
  if (operator?.name !== 'Operator' || lowerText(operator, doc) !== '=') return null;
  if (isExpressionBinder(tree, first, doc) || isConditionWord(prevOf(first), doc)) return null;
  const call = node.parent?.name === 'Statement' ? statementCall(node, doc) : groupCall(node, doc);
  const path = chainAt(node, doc);
  if (!call || !path) return null;
  // Only component constructors (VALUE, CORRESPONDING) take component chains (`sub-comp = 1`).
  return first.from < end.from && !COMPONENT_OPERATORS.has(call.operator)
    ? null
    : { ...call, path };
}

/**
 * The call whose parentheses `group` are: `m( ... )`, `NEW c( ... )`, `VALUE tt( ... )`, also for
 * a row in a component constructor's: `VALUE tt( ( ... ) )`.
 */
function calling(group: SyntaxNode | null, doc: Text): Call | null {
  if (group?.name !== 'ParenGroup') return null;
  const name = group.prevSibling;
  if (name?.to === group.from) {
    const callee = name.name === 'Identifier' ? chainAt(name, doc) : null;
    return callee && { callee, operator: constructorOf(chainStart(name), callee, doc) };
  }
  if (isConditionWord(prevOf(group), doc)) return null;
  const outer = calling(group.parent, doc);
  return outer && COMPONENT_OPERATORS.has(outer.operator) ? outer : null;
}

/** The call whose parentheses hold `node`, if those name parameters or components. */
function groupCall(node: SyntaxNode, doc: Text): Call | null {
  const call = calling(node.parent, doc);
  if (!call) return null;
  const { operator } = call;
  return !operator || operator === 'new' || COMPONENT_OPERATORS.has(operator) ? call : null;
}

/**
 * The call a statement makes whose formal parameters (`node` one) stand outside parentheses:
 * `CALL METHOD lo->m EXPORTING p = 1`, `CREATE OBJECT lo [TYPE c] EXPORTING p = 1`, `RAISE
 * EXCEPTION TYPE c EXPORTING p = 1`. Not CALL FUNCTION: the document does not declare function
 * modules' parameters.
 */
function statementCall(node: SyntaxNode, doc: Text): Call | null {
  const head = headOf(node.parent, doc);
  if (!head) return null;
  const [words, second] = head;
  if (CALLING.has(words)) return callAt(targetOf(node, second), '', doc);
  if (!CREATING.has(words)) return null;
  const target = targetOf(node, second);
  const after = nextOf(second);
  if (after && isWord(after, 'type', doc) && nextOf(after)?.name === ':')
    return callAt(target, 'new', doc);
  const type = typeAfter(target, doc);
  if (type !== undefined) return type && callAt(type, 'new', doc);
  return words === 'create object' ? callAt(target, 'object', doc) : null;
}

/** The first two words of a statement, lower-cased and separated by a space, and its second word. */
function headOf(statement: SyntaxNode | null, doc: Text): [string, SyntaxNode] | null {
  const first = statement?.name === 'Statement' ? statement.firstChild : null;
  const second = first && nextOf(first);
  if (first?.name !== 'Keyword' || second?.name !== 'Keyword') return null;
  return [`${lowerText(first, doc)} ${lowerText(second, doc)}`, second];
}

/**
 * The start of the target of the part of a statement `node` is in, after its `second` word or a
 * chain's `:` or `,`: `a` and `lo` of `CALL METHOD: a, lo->b EXPORTING p = 1.`
 */
function targetOf(node: SyntaxNode, second: SyntaxNode): SyntaxNode {
  let target = node;
  for (let n = prevOf(node); n && n.from !== second.from; n = prevOf(n)) {
    if (n.name === ':' || n.name === ',') break;
    target = n;
  }
  return target;
}

/** The call on the chain that starts at `node`. */
function callAt(node: SyntaxNode, operator: string, doc: Text): Call | null {
  const callee = chainAt(chainEnd(node), doc);
  return callee && { callee, operator };
}

/**
 * The class after TYPE, which comes before the parameters (`CREATE OBJECT o [AREA HANDLE h] TYPE
 * c EXPORTING ...`): undefined without TYPE, null for one the document cannot tell (`TYPE (name)`).
 */
function typeAfter(node: SyntaxNode, doc: Text): SyntaxNode | null | undefined {
  for (
    let n: SyntaxNode | null = node;
    n && n.name !== ',' && n.name !== '.' && !isWord(n, 'exporting', doc);
    n = nextOf(n)
  ) {
    if (!isWord(n, 'type', doc)) continue;
    const type = nextOf(n);
    return type?.name === 'Identifier' ? type : null;
  }
  return undefined;
}

/** What the formal parameter or component chain a call names resolves to. */
function argument(place: Place, { callee, operator, path }: Argument): Found | undefined {
  if (COMPONENT_OPERATORS.has(operator))
    return resolvePath(place, [...callee, '-', ...path], 'type');
  const method = operator ? 'constructor' : (callee.at(-1) ?? '');
  return parameterIn(
    place,
    methodIn(place, calledClass(place, callee, operator), method),
    path[0]!,
  );
}

/**
 * The class or interface whose method a call names, if code at the place may call it (a private
 * method's parameters are no names outside its class): `lo`'s in `lo->m`, the own for `m`, the
 * one a constructor creates.
 */
function calledClass(place: Place, callee: string[], operator: string): string | undefined {
  if (operator === 'new') return callee.join('');
  const typeOf = (path: string[]) => resolve(resolvePath(place, path, 'data'))?.typing.ref;
  if (operator) return typeOf(callee);
  const left = callee.slice(0, -1);
  if (!resolvePath(place, [...left, `${callee.at(-1)}${CALL}`], 'data')) return undefined;
  return left.length ? typeOf(left) : place.owner?.label.toLowerCase();
}

/** The selector right after a name ('' if none): `lcl` in `lcl=>x` is a class. */
function selectorAfter(node: SyntaxNode, doc: Text): string {
  const next = node.nextSibling;
  return next && SELECTORS.has(next.name) && next.from === node.to
    ? lowerText(next, doc).slice(0, 2)
    : '';
}

// Keywords after which a name is looked up as other than data: `PERFORM f`, `... PERFORMING f ON
// END OF TASK`, `CLASS c DEFINITION DEFERRED`, `INTERFACES lif`.
const KIND_AFTER = new Map<string, Kind>([
  ['perform', 'procedure'],
  ['performing', 'procedure'],
  ['class', 'class'],
  ['interface', 'class'],
  ['interfaces', 'class'],
]);
// Keywords a list of classes and interfaces follows: `FRIENDS a b`, `RAISING a RESUMABLE(b)`,
// `CATCH a b`, `CATCH BEFORE UNWIND a b`.
const CLASS_LISTS = new Set(['friends', 'raising', 'catch', 'unwind']);
// The words one class follows, a name among them as `*`: `INHERITING FROM c`, `FOR EVENT e OF c`.
// Elsewhere FROM and OF name data or types (`SELECT FROM`, `TABLE OF`).
const CLASS_AFTER = new Set(['inheriting from', 'event * of']);

/**
 * What a name and the chain it ends refer to, as they stand: the chain (see chainAt), a method a
 * chain ends calling as `name( )`, the selector right after the name, and what the chain's start
 * is looked up as.
 */
interface Reference {
  chain: string[];
  after: string;
  kind: Kind;
}

/** The reference the name `node` makes, see Reference; null after a table expression. */
function referenceAt(node: SyntaxNode, doc: Text): Reference | null {
  const chain = chainAt(node, doc);
  if (!chain) return null;
  const first = chainStart(node);
  const kind = constructorOf(first, chain, doc) ? constructedKind(first, doc) : kindAt(first, doc);
  // `run( )` names the method where a variable `run` is seen.
  if (kind === 'data' && callsMethod(node, doc)) chain.push(`${chain.pop()}${CALL}`);
  return { chain, after: selectorAfter(node, doc), kind };
}

/**
 * The constructor operator (lower case) a chain names the type of (`VALUE lcl=>ty( )`), '' if
 * none: past the parentheses (`NEW lcl( )->m`) it names what the constructor gives.
 */
const constructorOf = (first: SyntaxNode, chain: readonly string[], doc: Text): string =>
  chain[0]?.includes(CALL) ? '' : constructorBefore(first, doc).toLowerCase();

/** A constructor's operand: a type before its parentheses (`VALUE t( )`), data else (`VALUE c`). */
const constructedKind = (first: SyntaxNode, doc: Text): Kind =>
  chainOf(first, operandEnd(first), doc).includes(CALL) ? 'type' : 'data';

/** The kind of a `BlockHeader` name, including `METHOD m.` as a call rather than a parameter. */
function headerKind(node: SyntaxNode, prev: SyntaxNode | null): Kind | undefined {
  if (node.parent?.name === 'BlockHeader' && prev?.name === 'METHOD') return 'call';
  return headerNamespace(node);
}

/** The keyword directly governing `prev` (`prev` itself, or the keyword before `:` in a chain). */
function keywordBefore(prev: SyntaxNode | null): SyntaxNode | null {
  if (!prev) return null;
  if (prev.name === 'Keyword') return prev;
  if (prev.name === ':') return prevOf(prev);
  if (prev.name !== ',') return null;
  const first = prev.parent?.firstChild;
  return first?.name === 'Keyword' && nextOf(first)?.name === ':' ? first : null;
}

/**
 * What the name that starts a chain at `node` is looked up as, by where it stands: a block
 * header's name in its namespace, a name after `PERFORM` a procedure, one where only a class
 * stands (`classAt`) a class, a name after `TYPE` (`TYPE REF TO`, `TYPE TABLE OF`) a type (outside
 * declarations it may be data), others data. A constructor's operand: see constructedKind.
 */
function kindAt(node: SyntaxNode, doc: Text): Kind {
  const prev = prevOf(node);
  const header = headerKind(node, prev);
  if (header) return header;
  const kw = keywordBefore(prev);
  const kind = kw?.name === 'Keyword' ? KIND_AFTER.get(lowerText(kw, doc)) : undefined;
  if (kind) return kind;
  if (classAt(node, doc)) return 'class';
  if (!prev || !typedAfter(prev, doc)) return 'data';
  return inDeclaration(node, doc) ? 'type' : 'typeOrData';
}

/**
 * Whether a name stands where only a class or interface does: in a list after CLASS_LISTS (not
 * `MESSAGE ... RAISING e`, a classic exception), or after CLASS_AFTER.
 */
function classAt(node: SyntaxNode, doc: Text): boolean {
  if (CLASS_AFTER.has(wordsBefore(node, 2, doc)) || CLASS_AFTER.has(wordsBefore(node, 3, doc)))
    return true;
  const head = listHead(node, doc);
  if (!head || !CLASS_LISTS.has(lowerText(head, doc))) return false;
  return !isWord(head, 'raising', doc) || !isWord(head.parent?.firstChild ?? null, 'message', doc);
}

/** The `count` tokens before `node`, lower-cased and separated by spaces, a name as `*`. */
function wordsBefore(node: SyntaxNode, count: number, doc: Text): string {
  const words: string[] = [];
  for (let n = prevOf(node); n && words.length < count; n = prevOf(n))
    words.unshift(n.name === 'Identifier' ? '*' : lowerText(n, doc));
  return words.join(' ');
}

/**
 * The keyword a list of names that `node` is in follows: FRIENDS of `FRIENDS a b`, RAISING of
 * `RAISING a RESUMABLE(b)` for `a` and `b`.
 */
function listHead(node: SyntaxNode, doc: Text): SyntaxNode | null {
  let n: SyntaxNode | null = node;
  if (node.parent?.name === 'ParenGroup') {
    if (!isWord(prevOf(node.parent), 'resumable', doc)) return null;
    n = node.parent;
  }
  do n = prevOf(n);
  while (n && (n.name === 'Identifier' || n.name === 'ParenGroup' || isWord(n, 'resumable', doc)));
  return n && KEYWORD.test(n.name) ? n : null;
}

/**
 * Whether a name is called as a method: `m( )`, `lo->m( x )`, `CALL METHOD lo->m`, each target
 * of `CALL METHOD: a, b`. Not offset and length (`lv(2)`), whose parentheses hold no blank after
 * `(`, nor `CALL METHOD (name)`.
 */
function callsMethod(node: SyntaxNode, doc: Text): boolean {
  const group = node.nextSibling;
  if (group?.name === 'ParenGroup' && group.from === node.to)
    return /^\(\s|^\(\)/u.test(doc.sliceString(node.to, node.to + 2));
  const head = chainEnd(node).from === node.from ? headOf(node.parent, doc) : null;
  return head?.[0] === 'call method' && targetOf(node, head[1]).from === chainStart(node).from;
}

/** Whether the keywords that end at `last` name a type: `TYPE`, `TYPE STANDARD TABLE OF`. */
function typedAfter(last: SyntaxNode, doc: Text): boolean {
  for (let n: SyntaxNode | null = last; n?.name === 'Keyword'; n = prevOf(n)) {
    const word = lowerText(n, doc);
    if (word === 'type' || word === 'like') return word === 'type';
  }
  return false;
}

/** A stretch of the document: the editor's visible ranges, say. */
interface Range {
  from: number;
  to: number;
}

/** The parts of `ranges` (sorted, not overlapping) inside `area`. */
function within(area: Range, ranges: readonly Range[]): Range[] {
  return ranges
    .map((r) => ({ from: Math.max(r.from, area.from), to: Math.min(r.to, area.to) }))
    .filter((r) => r.from <= r.to);
}

/** The procedure around `node` if it declares what starts at `at`, but for its own header name. */
function procedureOf(node: SyntaxNode, at: Identity): SyntaxNode | null {
  let n = node.parent;
  while (n && !PROCEDURES.has(n.name)) n = n.parent;
  if (!n || typeof at !== 'number' || at < n.from || n.to <= at) return null;
  return headerName(n.firstChild)?.from === at ? null : n;
}

/**
 * Every occurrence of the name `node` refers to (including `node`): the names that resolve to the
 * same declaration, or, undeclared, alike. In `ranges` only, if given, as the editor marks only
 * what it shows.
 */
export function occurrences(
  state: EditorState,
  node: SyntaxNode,
  ranges?: readonly Range[],
): SyntaxNode[] {
  const { doc } = state;
  const tree = syntaxTree(state);
  const key = nameText(node, doc);
  const target = identityOf(tree, node, doc);
  const isTarget = (n: SyntaxNode) =>
    nameText(n, doc) === key && isName(tree, n, doc) && identityOf(tree, n, doc) === target;
  // A name a procedure body declares occurs only in it; its header name is visible outside.
  const area = procedureOf(node, target) ?? tree.topNode;
  const found: SyntaxNode[] = [];
  for (const { from, to } of within(area, ranges ?? [area])) {
    tree.iterate({
      from,
      to,
      // The ABAP tree, also where abapWithSql mounts SQL trees.
      mode: IterMode.IgnoreMounts,
      enter: (ref) => {
        // A name both ranges touch belongs to the first.
        if (NAME_TOKENS.has(ref.name) && ref.from >= from && isTarget(ref.node))
          found.push(ref.node);
      },
    });
  }
  return found;
}

/** The declaration of the name `node` refers to, if the document has it: see occurrences. */
export function declarationOf(state: EditorState, node: SyntaxNode): SyntaxNode | null {
  const tree = syntaxTree(state);
  const identity = identityOf(tree, node, state.doc);
  return typeof identity === 'number' ? tree.resolve(identity, 1) : null;
}

/**
 * Select the declaration of the name at the main cursor and scroll it into view.
 * Returns false on the declaration itself or when the document has no known declaration.
 */
export const goToAbapDeclaration: StateCommand = ({ state, dispatch }) => {
  const node = nameAt(state, state.selection.main.head);
  const target = node && declarationOf(state, node);
  if (!target || target.from === node?.from) return false;
  dispatch(
    state.update({
      selection: { anchor: target.from, head: target.to },
      scrollIntoView: true,
      userEvent: 'select',
    }),
  );
  return true;
};
