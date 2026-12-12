// What the names of a document refer to. A name alone is looked up where it stands: the
// procedure, the method's parameters, the class and those it inherits from, then the global
// scope. A name after a selector (`lo->attr-comp`, `lcl=>ty`, `lif~m`, `lr->*`) is looked up in
// what the chain before it gives: a class's members or a structure's components, whose own type
// names are looked up where they are declared. Completion after a selector, occurrence
// highlighting and hover read names through it.
import type { Completion } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { EditorState, Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';

import {
  CHAIN,
  type ClassInfo,
  classScope,
  DEFINITIONS,
  globalPart,
  lineage,
  lowerText,
  type Member,
  type MethodAt,
  methodAt,
  type Place,
  placeAt,
  PROCEDURES,
  type Include,
  type Scope,
  scopeOf,
  SELECTORS,
  type Typing,
} from './scope.ts';
import { nextOf, prevOf } from './siblings.ts';

/** Whether a name is looked up as data or as a type first. */
type Kind = 'data' | 'type';

/** A typing a lookup finds, with where its names are looked up and where it is declared. */
interface Found {
  typing: Typing | undefined;
  /** Where the names in the typing are looked up: the place, a class's scope or the global one. */
  site: Place;
  /** Where the positions in the typing (its components') count from. */
  base: number;
  /** The start of the declaring name, if the document has it. */
  at: number | undefined;
}

/** A typing followed to one that tells a class or components. */
type Resolved = Found & { typing: Typing };

/** A scope with the place its typings are read at and where its positions count from. */
interface Level {
  scope: Scope;
  site: Place;
  base: number;
}

/** A link of a chain: the selector before a name, the name, and the selector after it ('' last). */
interface Link {
  selector: string;
  name: string;
  after: string;
}

// The selectors in a chain's text.
const SPLIT = /(->|=>|~|-)/u;
// Following typings through more nested lookups than this means a cycle (`TYPES a TYPE a-b`).
const MAX_DEPTH = 24;
let depth = 0;

/** `f()`, unless lookups are nested too deep. */
function nested<T>(f: () => T | undefined): T | undefined {
  if (depth > MAX_DEPTH) return undefined;
  depth++;
  try {
    return f();
  } finally {
    depth--;
  }
}

const ownerKey = (place: Place) => place.owner?.label.toLowerCase();

/** The place a class's declarations are read at: its scope, those it inherits from, the global one. */
const classSite = (place: Place, info: ClassInfo): Place => ({
  tree: place.tree,
  doc: place.doc,
  global: place.global,
  owner: info,
});

/** A class's scope as a lookup level. */
const classLevel = (place: Place, info: ClassInfo): Level => ({
  scope: classScope(place, info),
  site: classSite(place, info),
  base: info.from,
});

/** The typing of `key` in a scope: as a type or data, or a method's RETURNING parameter's. */
function typingIn(scope: Scope, key: string, kind: Kind): Typing | undefined {
  const [first, second] = kind === 'type' ? [scope.types, scope.data] : [scope.data, scope.types];
  const typing = first.get(key) ?? second.get(key);
  if (typing) return typing;
  const method = scope.parameters.get(key);
  return method?.returning === undefined ? undefined : method.data.get(method.returning);
}

/** What `key` is in a level that declares it. */
function foundIn(level: Level, key: string, kind: Kind): Found | undefined {
  const at = level.scope.declared.get(key);
  if (at === undefined) return undefined;
  const { site, base } = level;
  return { typing: typingIn(level.scope, key, kind), site, base, at: base + at };
}

/** The parameter `key` of the method around the place. */
function parameterOf(place: Place, key: string): Found | undefined {
  const method = methodAt(place);
  return method ? parameterIn(place, method, key) : undefined;
}

/** The parameter `key` of a method, as the class or interface that declares it gives it. */
function parameterIn(place: Place, method: MethodAt, key: string): Found | undefined {
  const at = method.parameters.declared.get(key);
  if (at === undefined) return undefined;
  const { info } = method;
  const typing = method.parameters.data.get(key);
  return { typing, site: classSite(place, info), base: info.from, at: info.from + at };
}

/** The parameters of the method `method` of the class or interface `ref` (inherited too). */
function methodOf(place: Place, ref: string, method: string): MethodAt | null {
  for (const info of lineage(place, ref)) {
    const parameters = classScope(place, info).parameters.get(method);
    if (parameters) return { parameters, info };
  }
  return null;
}

/** The global name `key`. */
function globalName(place: Place, key: string, kind: Kind): Found | undefined {
  const { global } = place;
  const at = global.declared.get(key);
  if (at === undefined) return undefined;
  const typing = typingIn(global, key, kind);
  const site = { tree: place.tree, doc: place.doc, global };
  return { typing, site, base: (typing && global.bases.get(typing)) ?? 0, at };
}

/**
 * The name `key` as code at the place sees it: the procedure's own, the method's parameters, the
 * class's members and those of the classes it inherits from, the global names. A nearer name
 * hides a farther one.
 */
function lookup(place: Place, key: string, kind: Kind): Found | undefined {
  if (place.local?.declared.has(key)) {
    return foundIn({ scope: place.local, site: place, base: place.localFrom ?? 0 }, key, kind);
  }
  const parameter = kind === 'data' ? parameterOf(place, key) : undefined;
  if (parameter) return parameter;
  for (const info of lineage(place, ownerKey(place))) {
    const found = foundIn(classLevel(place, info), key, kind);
    if (found) return found;
  }
  return globalName(place, key, kind);
}

/** The class or interface `key` itself: before `=>` or `~`. */
function classNamed(place: Place, key: string): Found {
  const type = place.global.names.get(key)?.type;
  const at = type === 'class' || type === 'interface' ? place.global.declared.get(key) : undefined;
  return { typing: { ref: key }, site: place, base: 0, at };
}

/** A member of a class or interface `ref` or the classes it inherits from. */
function classMember(place: Place, ref: string, key: string, kind: Kind): Found | undefined {
  for (const info of lineage(place, ref)) {
    const found = foundIn(classLevel(place, info), key, kind);
    if (found) return found;
  }
  return undefined;
}

/** What a chain's first name gives: `me`, `super`, a class before `=>` / `~`, or a name. */
function start(place: Place, name: string, after: string, kind: Kind): Found | undefined {
  if (after === '=>' || after === '~') return classNamed(place, name);
  if (name !== 'me' && name !== 'super') return lookup(place, name, kind);
  const ref = name === 'me' ? ownerKey(place) : place.owner?.parent;
  return ref === undefined ? undefined : { typing: { ref }, site: place, base: 0, at: undefined };
}

/** The data a data reference points to: `lr->*`. */
function dereference(found: Resolved): Found | undefined {
  return found.typing.ref === undefined
    ? undefined
    : resolvePath(found.site, found.typing.ref, 'type');
}

/** A component of a structure, its own or one an INCLUDE takes over (`RENAMING WITH SUFFIX`). */
function component(found: Resolved, name: string): Found | undefined {
  const own = found.typing.components?.get(name);
  if (own) {
    const at = own.at === undefined ? undefined : found.base + own.at;
    return { typing: own, site: found.site, base: found.base, at };
  }
  for (const { typing, suffix } of found.typing.includes ?? []) {
    if (!name.endsWith(suffix.toLowerCase())) continue;
    const bare = name.slice(0, name.length - suffix.length);
    const hit = nested(() => {
      const included = resolve({ ...found, typing, at: undefined });
      return included && component(included, bare);
    });
    if (hit) return hit;
  }
  return undefined;
}

/** What a link gives after what the chain before it gives (`left`). */
function step(left: Found, link: Link, kind: Kind): Found | undefined {
  if (link.after === '=>' || link.after === '~') return classNamed(left.site, link.name);
  const resolved = resolve(left);
  if (!resolved) return undefined;
  if (link.selector === '-') return component(resolved, link.name);
  const { ref } = resolved.typing;
  if (ref === undefined) return undefined;
  if (left.site.global.classes.has(ref)) return classMember(resolved.site, ref, link.name, kind);
  // A data reference: `lr->*` is what it points to, `lr->comp` a component of that.
  const target = dereference(resolved);
  if (link.name === '*') return target;
  const line = resolve(target);
  return line && component(line, link.name);
}

/**
 * What a chain of names and selectors gives at the place: `lo->ms-c1`, `lcl=>ty_s`, split at
 * its selectors (a selector last: what the chain before it gives). Lower case.
 */
function resolvePath(place: Place, path: string | readonly string[], kind: Kind) {
  const parts = typeof path === 'string' ? path.split(SPLIT) : path;
  return nested(() => {
    let found = start(place, parts[0] ?? '', parts[1] ?? '', kind);
    for (let i = 2; found && i < parts.length; i += 2) {
      const link = {
        selector: parts[i - 1] ?? '',
        name: parts[i] ?? '',
        after: parts[i + 1] ?? '',
      };
      found = step(found, link, kind);
    }
    return found;
  });
}

/** Follows `type` and `like` to a typing that tells a class or components, if the document does. */
function resolve(found: Found | undefined): Resolved | undefined {
  return nested(() => {
    for (let i = 0; found?.typing && i < MAX_DEPTH; i++) {
      const { typing } = found;
      if (typing.ref !== undefined || typing.components) return found as Resolved;
      const path = typing.like ?? typing.type;
      if (path === undefined) return undefined;
      found = resolvePath(found.site, path, typing.like === undefined ? 'type' : 'data');
    }
    return undefined;
  });
}

/** The labels of a structure's components, those INCLUDE takes over in its place. */
function componentLabels(found: Resolved): string[] {
  const own = [...(found.typing.components?.values() ?? [])].map((c) => c.label ?? '');
  const includes = found.typing.includes ?? [];
  // From the last: each goes in where it stood among the components before it.
  for (let i = includes.length - 1; i >= 0; i--) {
    const { typing, suffix, index } = includes[i] as Include;
    const included = nested(() => resolve({ ...found, typing, at: undefined }));
    const labels = included ? (nested(() => componentLabels(included)) ?? []) : [];
    own.splice(index, 0, ...labels.map((label) => label + suffix));
  }
  return own;
}

// The class around a place with those it inherits from, per place: completion asks per member.
const viewers = new WeakMap<Place, ClassInfo[]>();

/** Whether a class or one it inherits from names one of `friends`, directly or by an interface. */
function befriended(place: Place, viewer: ClassInfo[], friends: string[]): boolean {
  if (!friends.length) return false;
  return viewer.some(
    (info) =>
      friends.includes(info.label.toLowerCase()) ||
      classScope(place, info).interfaces.some((name) => friends.includes(name)),
  );
}

/**
 * Whether code at the place sees a member `info` declares: a public one anywhere, a protected one
 * in the class and its subclasses, a private one in the class; any in friends and their subclasses.
 */
export function visible(place: Place, info: ClassInfo, member: Member): boolean {
  if (member.visibility === 'public') return true;
  let viewer = viewers.get(place);
  if (!viewer) viewers.set(place, (viewer = lineage(place, ownerKey(place))));
  if (viewer[0] === info || (member.visibility === 'protected' && viewer.includes(info)))
    return true;
  return befriended(place, viewer, info.friends);
}

/**
 * The members a class or interface declares that the place sees, with those of its interfaces as
 * `zif~name`; none of the interfaces in `open` (those whose members are being read: `INTERFACES
 * lif` in lif).
 */
function ownMembers(
  place: Place,
  info: ClassInfo,
  statics: boolean,
  open: Set<string>,
): Completion[] {
  const scope = classScope(place, info);
  const own = scope.members
    .filter((m) => (m.isStatic || !statics) && visible(place, info, m))
    .map((m) => m.option);
  const implemented = scope.interfaces.flatMap((name) => {
    const prefix = place.global.classes.get(name)?.label ?? name;
    const members = classMembers(place, name, statics, open) ?? [];
    return members.map((option) =>
      Object.assign({}, option, { label: `${prefix}~${option.label}` }),
    );
  });
  return [...own, ...implemented];
}

/**
 * The members of a class or interface the place sees (and those it inherits; implemented
 * interfaces' as `zif~name`), only static ones for `=>`. Null if the document does not define it.
 */
export function classMembers(
  place: Place,
  key: string,
  statics: boolean,
  open = new Set<string>(),
): Completion[] | null {
  const chain = lineage(place, key);
  if (!chain.length) return null;
  if (open.has(key)) return [];
  open.add(key);
  const seen = new Set<string>();
  const members = chain
    .flatMap((info) => ownMembers(place, info, statics, open))
    .filter((o) => !seen.has(o.label.toLowerCase()) && seen.add(o.label.toLowerCase()));
  open.delete(key);
  return members;
}

/**
 * The options after a selector chain (`lo->`, `zcl=>`, `ls-sub-`, `zif~`, `lr->`, `lr->*-`):
 * members of a class or interface the document defines, or components of a structure it types.
 * Null if it does not tell.
 */
export function membersAfter(place: Place, path: readonly string[]): Completion[] | null {
  const selector = path.at(-1);
  const parts = path.map((part) => part.toLowerCase());
  const left = resolve(resolvePath(place, parts, 'data'));
  if (!left) return null;
  const { ref } = left.typing;
  let structure: Resolved | undefined = selector === '-' ? left : undefined;
  if (ref !== undefined && selector !== '-') {
    if (place.global.classes.has(ref)) return classMembers(place, ref, selector === '=>');
    if (selector === '->') structure = resolve(dereference(left));
  }
  if (!structure?.typing.components) return null;
  return componentLabels(structure).map((label) => ({ label, type: 'property' }));
}

// Occurrences and declarations of a name, for occurrence highlighting and hover: names are the
// same name where they resolve to the same declaration.

// Tokens that are names; keywords, literals and comments never are.
const NAME_TOKENS = new Set(['Identifier', 'VariableDefinition', 'FieldSymbol']);

/** The name token at `pos` (before or after it), if any. */
export function nameAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [-1, 1] as const) {
    const node = tree.resolveInner(pos, side);
    if (NAME_TOKENS.has(node.name)) return node;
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

/**
 * The chain of names and selectors that ends with the name `node`, split at its selectors and
 * lower-cased: `['lo', '->', 'run']`, `['run']` alone. Null when it starts with a selector: it
 * follows a call or a table expression (`get( )->run`).
 */
function chainAt(node: SyntaxNode, doc: Text): string[] | null {
  const first = chainStart(node);
  if (SELECTORS.has(first.name)) return null;
  return doc.sliceString(first.from, node.to).toLowerCase().split(SPLIT);
}

/** The first token of the chain of names and selectors that ends with `node`. */
function chainStart(node: SyntaxNode): SyntaxNode {
  let first = node;
  for (let n = node.prevSibling; n && CHAIN.has(n.name) && n.to === first.from; n = n.prevSibling)
    first = n;
  return first;
}

/**
 * A call a name is a formal parameter of: `m( p = 1 )`, `lo->m( EXPORTING p = 1 )`, `NEW c( p
 * = 1 )` (the constructor's), `VALUE t( comp = 1 )` (a component of `t`'s line).
 */
interface Call {
  /** The chain the parentheses follow, lower-cased and split: `['lo', '->', 'm']`. */
  callee: string[];
  /** The constructor operator before it (`new`, `value`, `corresponding`), '' for a method. */
  operator: string;
}

// Constructor operators whose parentheses name components of their type's line.
const COMPONENT_OPERATORS = new Set(['value', 'corresponding']);

/** The call whose formal parameter (or component) `node` names, before its `=`. */
function callOf(node: SyntaxNode, doc: Text): Call | null {
  const name = calleeName(node, doc);
  const first = name && chainStart(name);
  const callee = name && chainAt(name, doc);
  if (!first || !callee) return null;
  const word = prevOf(first);
  const keyword = word?.name === 'Keyword' ? lowerText(word, doc) : '';
  const constructs = keyword === 'new' || COMPONENT_OPERATORS.has(keyword);
  return { callee, operator: constructs ? keyword : '' };
}

/** The name the parentheses around `node` follow, if `=` follows `node`: `m` of `m( p = 1 )`. */
function calleeName(node: SyntaxNode, doc: Text): SyntaxNode | null {
  const group = node.parent;
  const operator = nextOf(node);
  if (group?.name !== 'ParenGroup' || operator?.name !== 'Operator') return null;
  const name = group.prevSibling;
  const adjacent = name?.name === 'Identifier' && name.to === group.from;
  return adjacent && lowerText(operator, doc) === '=' ? name : null;
}

/** What a formal parameter or component `key` of a call resolves to. */
function argument(place: Place, call: Call, key: string): Found | undefined {
  const { callee, operator } = call;
  if (COMPONENT_OPERATORS.has(operator)) {
    const type = resolve(resolvePath(place, callee, 'type'));
    return type && component(type, key);
  }
  const method = operator === 'new' ? 'constructor' : (callee.at(-1) ?? '');
  const ref = operator === 'new' ? callee.join('') : methodOwner(place, callee);
  const found = ref === undefined ? null : methodOf(place, ref, method);
  return found ? parameterIn(place, found, key) : undefined;
}

/** The class or interface whose method a call's chain names: `lo` in `lo->m`, the own for `m`. */
function methodOwner(place: Place, callee: string[]): string | undefined {
  if (callee.length === 1) return ownerKey(place);
  return resolve(resolvePath(place, callee.slice(0, -1), 'data'))?.typing.ref;
}

/** The last name of the chain that starts at `node`: `m` of `zif~m`. */
function chainEnd(node: SyntaxNode): SyntaxNode {
  let end = node;
  for (let n = node.nextSibling; n && CHAIN.has(n.name) && n.from === end.to; n = n.nextSibling)
    end = n;
  return end;
}

/** The selector right after a name ('' if none): `lcl` in `lcl=>x` is a class. */
function selectorAfter(node: SyntaxNode, doc: Text): string {
  const next = node.nextSibling;
  return next && SELECTORS.has(next.name) && next.from === node.to
    ? lowerText(next, doc).slice(0, 2)
    : '';
}

/** What a name stands for: its declaration's start, or a key that undeclared names share. */
type Identity = number | string;

/** Resolves the names of a document, remembering what a scope's names resolve to. */
class Resolver {
  private readonly tree: Tree;
  private readonly doc: Text;
  private readonly memo = new Map<string, Identity>();

  constructor(state: EditorState) {
    this.tree = syntaxTree(state);
    this.doc = state.doc;
  }

  /**
   * What the name `node` stands for: the start of its declaration (its own, on a declaration), or
   * for a name the document does not declare a key it shares with the names that resolve alike.
   */
  identity(node: SyntaxNode): Identity {
    const home = this.home(node);
    if (home.scope.declaring.has(node.from - home.node.from)) return node.from;
    const call = callOf(node, this.doc);
    if (call) {
      const callee = `${call.operator} ${call.callee.join('')}( ${lowerText(node, this.doc)}`;
      return this.remember(`${home.node.from}:${callee}`, () => this.argument(node, call));
    }
    const chain = chainAt(node, this.doc);
    if (!chain) return '?';
    const after = selectorAfter(node, this.doc);
    const key = `${home.node.from}:${chain.join('')}${after}`;
    return this.remember(key, () => this.resolve(node, chain, after));
  }

  /** What `key` stands for: remembered, else `compute`d. */
  private remember(key: string, compute: () => Identity): Identity {
    let identity = this.memo.get(key);
    if (identity === undefined) this.memo.set(key, (identity = compute()));
    return identity;
  }

  /** What a formal parameter of a call resolves to, see identity. */
  private argument(node: SyntaxNode, call: Call): Identity {
    const place = placeAt(this.tree, node.to, this.doc);
    return argument(place, call, lowerText(node, this.doc))?.at ?? '?(';
  }

  /** What a name a chain ends with resolves to, see identity. */
  private resolve(node: SyntaxNode, chain: string[], after: string): Identity {
    const place = placeAt(this.tree, node.to, this.doc);
    const found = resolvePath(place, after ? [...chain, after] : chain, 'data');
    if (found?.at !== undefined) return found.at;
    if (chain.length === 1) return '?';
    // An undeclared member: the same as those of what the chain before it resolves to alike.
    const left = resolve(resolvePath(place, chain.slice(0, -1), 'data'));
    return `?${left?.typing.ref ?? left?.at ?? ''}${chain.at(-2)}`;
  }

  /**
   * The innermost procedure or class or interface definition around `node`, else its top-level
   * node, with the names declared there.
   */
  private home(node: SyntaxNode): { node: SyntaxNode; scope: Scope } {
    let top = node;
    for (let n = node.parent; n?.parent; n = n.parent) {
      if (PROCEDURES.has(n.name) || (DEFINITIONS.has(n.name) && !this.implementation(n)))
        return { node: n, scope: scopeOf(this.tree, n, this.doc) };
      top = n;
    }
    return { node: top, scope: globalPart(top, this.doc) };
  }

  /** Whether a class block is an implementation: it declares no names outside its methods. */
  private implementation(block: SyntaxNode): boolean {
    const name = block.firstChild?.firstChild?.nextSibling;
    const word = name?.nextSibling;
    return word?.name === 'Keyword' && lowerText(word, this.doc) === 'implementation';
  }
}

/** A stretch of the document: the editor's visible ranges, say. */
export interface Range {
  from: number;
  to: number;
}

/** The parts of `ranges` (sorted, not overlapping; all of `scope` if none) inside `scope`. */
function within(scope: SyntaxNode, ranges: readonly Range[] = [scope]): Range[] {
  return ranges
    .map((r) => ({ from: Math.max(r.from, scope.from), to: Math.min(r.to, scope.to) }))
    .filter((r) => r.from <= r.to);
}

/** The name nodes in `ranges` named `key` (lower case) that `keep` accepts, in document order. */
function find(
  state: EditorState,
  ranges: readonly Range[],
  key: string,
  keep: (n: SyntaxNode) => boolean,
) {
  const found: SyntaxNode[] = [];
  const tree = syntaxTree(state);
  for (const { from, to } of ranges) {
    tree.iterate({
      from,
      to,
      enter: (ref) => {
        // A name both ranges touch belongs to the first; the length check spares reading text.
        if (
          NAME_TOKENS.has(ref.name) &&
          ref.from >= from &&
          ref.to - ref.from === key.length &&
          lowerText(ref.node, state.doc) === key &&
          keep(ref.node)
        ) {
          found.push(ref.node);
        }
      },
    });
  }
  return found;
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
  const tree = syntaxTree(state);
  const resolver = new Resolver(state);
  const target = resolver.identity(node);
  // A name a procedure declares occurs only in it.
  const proc = procedureAt(tree, node.to);
  const local = proc && typeof target === 'number' && proc.from <= target && target < proc.to;
  const area = local ? proc : tree.topNode;
  const key = lowerText(node, state.doc);
  // A method's parameter occurs only in its declaration and the method's implementations.
  const method = typeof target === 'number' ? parameterOwner(state, target, key) : null;
  const keep = (n: SyntaxNode) =>
    (!method ||
      n.from === target ||
      implementing(n, method, state.doc) ||
      callOf(n, state.doc) !== null) &&
    resolver.identity(n) === target;
  return find(state, within(area, ranges), key, keep);
}

/** The method (lower case) whose parameter `key` is declared at `at`, if one is. */
function parameterOwner(state: EditorState, at: number, key: string): string | null {
  const tree = syntaxTree(state);
  let block: SyntaxNode | null = tree.resolveInner(at, 1);
  while (block && !DEFINITIONS.has(block.name)) block = block.parent;
  if (!block) return null;
  for (const [method, parameters] of scopeOf(tree, block, state.doc).parameters)
    if (parameters.declared.get(key) === at - block.from) return method;
  return null;
}

/** Whether `node` is in an implementation of the method `method` (`METHOD m`, `METHOD zif~m`). */
function implementing(node: SyntaxNode, method: string, doc: Text): boolean {
  let block = node.parent;
  while (block && !PROCEDURES.has(block.name)) block = block.parent;
  const name = block?.name === 'MethodBlock' ? block.firstChild?.firstChild?.nextSibling : null;
  const end = name && chainEnd(name);
  return !!end && lowerText(end, doc) === method;
}

/** The declaration of the name `node` refers to, if the document has it: see occurrences. */
export function declarationOf(state: EditorState, node: SyntaxNode): SyntaxNode | null {
  const identity = new Resolver(state).identity(node);
  return typeof identity === 'number' ? syntaxTree(state).resolve(identity, 1) : null;
}
