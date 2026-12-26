// Which declaration a name in the document refers to, for occurrence highlighting, hover and going
// to it. It reads from the syntax tree what a name stands for where it is written: a declaration,
// the parameter a call names, or the end of a chain of names, which resolve.ts looks up.
import { syntaxTree } from '@codemirror/language';
import type { EditorState, StateCommand, Text } from '@codemirror/state';
import { IterMode, type SyntaxNode, type Tree } from '@lezer/common';

import {
  CALL,
  chainEnd,
  chainOf,
  chainStart,
  constructorBefore,
  operandEnd,
  partsOf,
} from './chains.ts';
import { openingName } from './declarations.ts';
import {
  DEFINITIONS,
  KEYWORD,
  NAME_TOKENS,
  nameFrom,
  PROCEDURES,
  SELECTORS,
  spanAt,
} from './nodes.ts';
import { bindersIn } from './resolve-binders.ts';
import {
  type Found,
  type Kind,
  type MethodAt,
  methodIn,
  parameterIn,
  resolve,
  resolvePath,
} from './resolve.ts';
import { globalPart, type Place, placeAt, scopeOf } from './scope.ts';
import { isWord, lowerText, nextOf, prevOf, unchained } from './siblings.ts';
import { isOpenSqlName } from './sql-names.ts';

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
  // A built-in type, unless the document declares one that is called so: `TYPES s TYPE string`.
  if (node.name === 'TypeName') return typeof identityOf(tree, node, doc) === 'number';
  if (node.parent!.name === 'ExecSqlBlock') return chainStart(node).prevSibling!.name === ':';
  // An inline declaration names no column, not even below a SELECT without its period.
  return node.name === 'VariableDefinition' || !isOpenSqlName(tree, node, doc);
}

/**
 * What a name stands for: its declaration's start, or for a name the document does not declare
 * what stands before it, which it shares with the names that resolve alike.
 */
type Identity = number | string;

/** Identity of an undeclared call argument, scoped to its call target so unrelated calls stay apart. */
function unresolvedArgument(place: Place, { callee, operator, path }: Argument): string {
  const prefix = callee.slice(0, -1);
  const receiver = prefix.length ? resolve(resolvePath(place, prefix, 'data')) : undefined;
  const owner = receiver?.typing.ref ?? receiver?.at ?? prefix.join('');
  return `(${operator}:${owner}:${callee.at(-1)}:${path.join('')}`;
}

/** What the name `node` stands for: the start of its declaration (its own, on a declaration). */
function identityOf(tree: Tree, node: SyntaxNode, doc: Text): Identity {
  // `END OF s` / `END OF ENUM s` names the structure or enum it closes.
  const name = openingName(node, doc) ?? node;
  if (declares(tree, name, doc)) return name.from;
  const place = placeAt(tree, name.to, doc);
  const call = callOf(name, doc);
  if (call) return argument(place, call)?.at ?? unresolvedArgument(place, call);
  const { chain, after, kind } = referenceAt(name, doc);
  const found = resolvePath(place, after ? [...chain, after] : chain, kind);
  if (found?.at !== undefined) return found.at;
  // An undeclared member: the same as those of what the chain before it resolves to alike.
  const left = chain.length > 1 ? resolve(resolvePath(place, chain.slice(0, -1), kind)) : undefined;
  return [left?.typing.ref ?? left?.at, chain.at(-2)].join();
}

/** Whether `name` stands where it is declared, in its procedure, definition or expression. */
function declares(tree: Tree, name: SyntaxNode, doc: Text): boolean {
  const group = name.parent!;
  if (group.name === 'ParenGroup' && bindersIn(tree, group, doc).some(({ at }) => at === name.from))
    return true;
  let top = name;
  for (let node = group; node.parent; node = node.parent) {
    if (PROCEDURES.has(node.name) || DEFINITIONS.has(node.name))
      return scopeOf(tree, node, doc).declaring.has(name.from - node.from);
    top = node;
  }
  return globalPart(top, doc).declaring.has(name.from - top.from);
}

/**
 * The chain of names and selectors that ends with the name `node`, split at its selectors and
 * lower-cased, calls as `name( )` and table expressions as `name[ ]`: `['lo', '->', 'run']`,
 * `['lcl', '=>', 'create( )', '->', 'run']`, `['lt[ ]', '-', 'comp']`, `['run']` alone. It starts
 * with an empty name where a selector follows none, as after `tab[]-`.
 */
const chainAt = (node: SyntaxNode, doc: Text): string[] =>
  partsOf(chainOf(chainStart(node), node, doc).toLowerCase());

/**
 * A call a name is a formal parameter of: `m( p = 1 )`, `lo->m( EXPORTING p = 1 )`, `CALL METHOD
 * lo->m EXPORTING p = 1`, `NEW c( p = 1 )`, `CREATE OBJECT o TYPE c EXPORTING p = 1`, `RAISE
 * EXCEPTION TYPE c EXPORTING p = 1` (the constructor's), `VALUE t( comp = 1 )` and `NEW t( comp =
 * 1 )` (a component of the line of a data type `t`).
 */
interface Call {
  /** What is called, lower-cased and split: `['lo', '->', 'm']`, `['#']` of `VALUE #( )`. */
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

// Constructor operators whose parentheses name components of their type's line, also in rows
// (`VALUE tt( ( comp = 1 ) )`), those of NEW only where it is no class.
const COMPONENT_OPERATORS = new Set(['value', 'corresponding', 'new']);
// Statements that pass formal parameters outside parentheses: to a method, event or function module.
const CALLING = new Set(['call method', 'call badi', 'call function', 'raise event']);
// Those that pass them to the constructor of the class after TYPE, else of the variable's.
const CREATING = new Set([
  'create object',
  'raise exception',
  'raise resumable',
  'raise shortdump',
]);
// Words before a condition in parentheses or a name that starts one: `WHERE ( a = 1 )`.
const BEFORE_CONDITION = new Set(['where', 'until', 'while', 'not', 'and', 'or', 'equiv']);

/** Whether a condition starts at `node`: its `a = 1` compares and passes no parameter. */
function startsCondition(node: SyntaxNode, doc: Text): boolean {
  const word = prevOf(node);
  return !!word && KEYWORD.test(word.name) && BEFORE_CONDITION.has(lowerText(word, doc));
}

/** The call whose formal parameter (or component) `node` names, before its `=`. */
function callOf(node: SyntaxNode, doc: Text): Argument | null {
  const operator = nextOf(chainEnd(node));
  if (!operator || lowerText(operator, doc) !== '=' || startsCondition(chainStart(node), doc))
    return null;
  const parent = node.parent!;
  const call = parent.name === 'ParenGroup' ? groupCall(parent, doc) : statementCall(node, doc);
  return call && { ...call, path: chainAt(node, doc) };
}

/**
 * The call whose formal parameters or components the names in `group` are: `m( ... )`, `NEW c(
 * ... )`, `VALUE tt( ... )`, also a row in it: `VALUE tt( ( ... ) )`. Null for other parentheses,
 * and other constructors, which hold expressions.
 */
function groupCall(group: SyntaxNode, doc: Text): Call | null {
  if (group.name !== 'ParenGroup') return null;
  const name = group.prevSibling;
  if (name?.to !== group.from) {
    const outer = startsCondition(group, doc) ? null : groupCall(group.parent!, doc);
    return outer && COMPONENT_OPERATORS.has(outer.operator) ? outer : null;
  }
  // `#` stands for a type the context gives. Not a built-in function: `xsdbool( a = b )`.
  if (!NAME_TOKENS.has(name.name) && lowerText(name, doc) !== '#') return null;
  const callee = chainAt(name, doc);
  const operator = constructorOf(chainStart(name), callee, doc);
  return !operator || COMPONENT_OPERATORS.has(operator) ? { callee, operator } : null;
}

/** The first two words of a statement, lower-cased and separated by a space. */
const wordsOf = (statement: SyntaxNode, doc: Text): string => {
  const first = statement.firstChild!;
  const second = nextOf(first);
  return second ? `${lowerText(first, doc)} ${lowerText(second, doc)}` : '';
};

/**
 * The tokens of the statement `node` is in, one of a chain written out: for `b` in `CALL METHOD: a,
 * b.` those of `CALL METHOD b`.
 */
const statementTokens = (node: SyntaxNode): SyntaxNode[] =>
  spanAt(unchained(node.parent!), node.from)!.tokens;

/**
 * The call a statement makes whose formal parameters (`node` one) stand outside parentheses:
 * `CALL METHOD lo->m EXPORTING p = 1`, `CREATE OBJECT lo [TYPE c] EXPORTING p = 1`, `RAISE
 * EXCEPTION TYPE c EXPORTING p = 1`.
 */
function statementCall(node: SyntaxNode, doc: Text): Call | null {
  const words = wordsOf(node.parent!, doc);
  if (!CALLING.has(words) && !CREATING.has(words)) return null;
  // What is called or created stands before its parameters: after TYPE, else the statement's words.
  const before = statementTokens(node).filter(({ from }) => from < node.from);
  const type = before.findIndex((n) => isWord(n, 'type', doc)) + 1;
  const name = before[type || 2];
  if (!name) return null;
  const callee = chainAt(chainEnd(name), doc);
  if (CALLING.has(words)) return { callee, operator: '' };
  return { callee, operator: type ? 'new' : 'object' };
}

/** What the formal parameter or component chain a call names resolves to. */
function argument(place: Place, { callee, operator, path }: Argument): Found | undefined {
  const component = COMPONENT_OPERATORS.has(operator)
    ? resolvePath(place, [...callee, '-', ...path], 'type')
    : undefined;
  const param = path.length === 1 ? path[0]! : '';
  return component ?? parameterIn(place, calledMethod(place, callee, operator), param);
}

/**
 * The method or event a call names, if code at the place may call it (a private method's
 * parameters are no names outside its class), or the constructor of the class it creates.
 */
function calledMethod(place: Place, callee: string[], operator: string): MethodAt | undefined {
  if (!operator) {
    const path = [...callee.slice(0, -1), `${callee.at(-1)}${CALL}`];
    return resolvePath(place, path, 'data')?.method;
  }
  let ref: string | undefined;
  if (operator === 'new') ref = callee.length === 1 ? callee[0] : '';
  else ref = resolve(resolvePath(place, callee, 'data'))?.typing.ref;
  return methodIn(place, ref, 'constructor');
}

/** The selector after a name, if any: `lcl` in `lcl=>x` is a class. */
function selectorAfter(node: SyntaxNode, doc: Text): string | undefined {
  const next = node.nextSibling;
  return next && SELECTORS.has(next.name) ? lowerText(next, doc) : undefined;
}

// Keywords after which a name is looked up as other than data. Those that open a block by the name
// of their node (`METHOD m.`): `CALL METHOD m` and `CALL FUNCTION f` may name data. Others by their
// text: `PERFORM f`, `... PERFORMING f ON END OF TASK`, `CLASS c DEFINITION DEFERRED`, `INTERFACES
// lif`.
const KIND_AFTER = new Map<string, Kind>([
  ['METHOD', 'call'],
  ['FORM', 'procedure'],
  ['FUNCTION', 'procedure'],
  ['MODULE', 'procedure'],
  ['perform', 'procedure'],
  ['performing', 'procedure'],
  ['class', 'class'],
  ['interface', 'class'],
  ['interfaces', 'class'],
]);
// Keywords a list of classes and interfaces follows: `FRIENDS a b`, `RAISING a RESUMABLE(b)`,
// `CATCH a b`, `CATCH BEFORE UNWIND a b`.
const CLASS_LISTS = new Set(['friends', 'raising', 'catch', 'unwind']);
// What stands in such a list, besides RESUMABLE before its parentheses.
const LISTED = new Set(['Identifier', 'ParenGroup']);
// The words one class follows, a name among them as `*`: `INHERITING FROM c`, `FOR EVENT e OF c`.
// Elsewhere FROM and OF name data or types (`SELECT FROM`, `TABLE OF`).
const CLASS_AFTER = new Set(['inheriting from', 'event * of']);

// Statements whose TYPE takes data that holds a kind, by their first word: `MESSAGE m TYPE c`,
// `RAISE EXCEPTION TYPE cx MESSAGE ID i TYPE c`, `DESCRIBE FIELD f TYPE c`, `CASE TYPE OF o`.
const KIND_STATEMENTS = new Set([
  'message',
  'raise',
  'describe',
  'open',
  'insert',
  'assign',
  'case',
]);
// The words after which their TYPE takes a type: `RAISE EXCEPTION TYPE cx`, `ASSIGN a TO <f>
// CASTING TYPE t`.
const BEFORE_TYPE = new Set(['exception', 'shortdump', 'casting']);

/**
 * What a name and the chain it ends refer to, as they stand: the chain (see chainAt), a method a
 * chain ends calling as `name( )`, the selector right after the name, and what the chain's start
 * is looked up as.
 */
interface Reference {
  chain: string[];
  after: string | undefined;
  kind: Kind;
}

/** The reference the name `node` makes, see Reference. */
function referenceAt(node: SyntaxNode, doc: Text): Reference {
  const chain = chainAt(node, doc);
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
  chain[0]!.includes(CALL) ? '' : constructorBefore(first, doc).toLowerCase();

/** A constructor's operand: a type before its parentheses (`VALUE t( )`), data else (`VALUE c`). */
const constructedKind = (first: SyntaxNode, doc: Text): Kind =>
  chainOf(first, operandEnd(first), doc).includes(CALL) ? 'type' : 'data';

/**
 * The token before `node` in its statement, one of a chain written out: PERFORM before `f` and
 * `g` of `PERFORM: f, g.`
 */
function tokenBefore(node: SyntaxNode): SyntaxNode | null {
  const prev = prevOf(node);
  if (prev?.name !== ':' && prev?.name !== ',') return prev;
  let colon = node.parent!.firstChild;
  while (colon && colon.name !== ':') colon = nextOf(colon);
  return colon && prevOf(colon);
}

/**
 * What the name that starts a chain at `node` is looked up as, by where it stands: after a keyword
 * of KIND_AFTER as it tells, where only a class stands (`classAt`) a class, after `TYPE` (`TYPE REF
 * TO`, `TYPE TABLE OF`) a type, elsewhere data. A constructor's operand: see constructedKind.
 */
function kindAt(node: SyntaxNode, doc: Text): Kind {
  const prev = tokenBefore(node);
  if (!prev) return 'data';
  const kind = KIND_AFTER.get(prev.name) ?? KIND_AFTER.get(lowerText(prev, doc));
  if (kind) return kind;
  if (classAt(node, doc)) return 'class';
  return followsType(prev, doc) ? 'type' : 'data';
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
  return !isWord(head, 'raising', doc) || !isWord(head.parent!.firstChild, 'message', doc);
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
  const parent = node.parent!;
  let head = prevOf(parent.name === 'ParenGroup' ? parent : node);
  while (head && (LISTED.has(head.name) || isWord(head, 'resumable', doc))) head = prevOf(head);
  return head;
}

/**
 * Whether a name is called as a method: `m( )`, `lo->m( x )`, `CALL METHOD lo->m`, each target
 * of `CALL METHOD: a, b`. Not offset and length (`lv(2)`), whose parentheses hold no blank after
 * `(`, nor `CALL METHOD (name)`.
 */
function callsMethod(node: SyntaxNode, doc: Text): boolean {
  const group = node.nextSibling;
  if (group?.name === 'ParenGroup' && group.from === node.to)
    return /[\s)]/u.test(doc.sliceString(group.from, group.from + 2));
  if (chainEnd(node).from !== node.from || wordsOf(node.parent!, doc) !== 'call method')
    return false;
  // METHOD itself reads as a name in `CALL METHOD.`
  return statementTokens(node)[2]?.from === chainStart(node).from;
}

/** Whether the keywords that end at `last` ask for a type: `TYPE`, `TYPE STANDARD TABLE OF`. */
function followsType(last: SyntaxNode, doc: Text): boolean {
  let word: SyntaxNode | null = last;
  while (word?.name === 'Keyword' && !isWord(word, 'type', doc)) word = prevOf(word);
  // `CREATE DATA a TYPE HANDLE b` has data there.
  return isWord(word, 'type', doc) && !isWord(last, 'handle', doc) && takesType(word!, doc);
}

/**
 * Whether the TYPE `word` takes a type, not data as in `CASE TYPE OF` or behind a message, field,
 * file or program.
 */
export function takesType(word: SyntaxNode, doc: Text): boolean {
  const before = prevOf(word);
  if (before && BEFORE_TYPE.has(lowerText(before, doc))) return true;
  // In the parentheses of a constructor its MESSAGE comes first: `THROW c( MESSAGE ID a TYPE b )`.
  const first = word.parent!.firstChild!;
  return !KIND_STATEMENTS.has(lowerText(first.name === '(' ? nextOf(first)! : first, doc));
}

/** A stretch of the document: the editor's visible ranges, say. */
interface Range {
  from: number;
  to: number;
}

/**
 * Every occurrence of the name `node` refers to (including `node`): the names that resolve to the
 * same declaration, or, undeclared, alike. In `ranges` (sorted, not overlapping) only, if given,
 * as the editor marks only what it shows.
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
  // shortcut: a name resolves the whole chain before it, so a chain that repeats it hundreds of
  // times takes a second; when code has such chains, resolve each from left to right once.
  const isTarget = (n: SyntaxNode) =>
    nameText(n, doc) === key && isName(tree, n, doc) && identityOf(tree, n, doc) === target;
  const found: SyntaxNode[] = [];
  for (const { from, to } of ranges ?? [tree.topNode]) {
    tree.iterate({
      from,
      to,
      // The ABAP tree, also where abapWithSql mounts SQL trees.
      mode: IterMode.IgnoreMounts,
      enter: (ref) => {
        // A name both ranges touch belongs to the first. Length check avoids materializing nodes.
        const len = ref.to - ref.from;
        if (
          NAME_TOKENS.has(ref.name) &&
          ref.from >= from &&
          len >= key.length &&
          len <= key.length + 2 &&
          isTarget(ref.node)
        )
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
  if (!target || target.from === node.from) return false;
  dispatch(
    state.update({
      selection: { anchor: target.from, head: target.to },
      scrollIntoView: true,
      userEvent: 'select',
    }),
  );
  return true;
};
