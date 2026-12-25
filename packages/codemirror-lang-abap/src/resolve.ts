// What the names of a document give. A name alone is looked up where it stands: the procedure, the
// method's parameters, the class and those it inherits from, then the global scope. A name after
// a selector (`lo->attr-comp`, `lcl=>ty`, `lif~m`, `lr->*`) is looked up in what the chain before
// it gives: a class's members or a structure's components, whose own type names are looked up
// where they are declared. A call in a chain (`lcl=>create( )->get( )-comp`, `NEW lcl( )->run`)
// gives its method's RETURNING parameter. Completion and references.ts read names through it.
import type { Completion } from '@codemirror/autocomplete';

import { findExpressionBinder } from './resolve-binders.ts';
import {
  type Block,
  CALL,
  type ClassInfo,
  classScope,
  lineage,
  localDeclared,
  type Member,
  type MethodAt,
  methodAt,
  methodIn,
  methodName,
  type Namespace,
  partsOf,
  type Place,
  placeAt,
  ROW,
  type Typing,
  visibleFrom,
} from './scope.ts';

/** The names a name is looked up among: those of a namespace, or the methods of a class. */
type Among = Namespace | 'call';

/**
 * What a name is looked up as: a data object, a type, a class or interface, a procedure (`PERFORM
 * f`), a method that is called, or what follows TYPE in a statement that declares nothing: a type
 * (`CREATE DATA r TYPE t`) or a data object (`TYPE HANDLE h`, `MESSAGE m TYPE c`).
 */
export type Kind = Among | 'typeOrData';

// What a name is looked up among, by kind, in order: what it names where it stands, then what it
// may stand for there too (`CATCH cx` and `INHERITING FROM c` name a class where data may stand).
const LOOKUP: Record<Kind, readonly Among[]> = {
  data: ['data', 'class', 'type'],
  type: ['type', 'class'],
  typeOrData: ['type', 'class', 'data'],
  call: ['call'],
  class: ['class'],
  procedure: ['procedure'],
};

/** A typing a lookup finds, with where its names are looked up and where it is declared. */
export interface Found {
  typing: Typing | undefined;
  /** Where the names in the typing are looked up: the place, a class's scope or the global one. */
  site: Place;
  /** Where the positions in the typing (its components') count from. */
  base: number;
  /** The start of the declaring name, if the document has it. */
  at: number | undefined;
}

/** A lookup whose typing is known. */
type Typed = Found & { typing: Typing };

/** A name in a chain after a selector, and the selector after it, if any. */
interface Link {
  selector: string | undefined;
  name: string;
  after: string | undefined;
  /** Whether only static members follow: after `=>`, also `lcl=>lif~`. */
  statics: boolean;
}

// Lookups nest as declarations name each other. Code that compiles stays far below both limits:
// they end lookups in circles (`TYPES a TYPE a-b`) and in structures that include each other over
// and over, which would take exponential time.
const MAX_DEPTH = 200;
const MAX_STEPS = 4000;
let depth = 0;
let steps = 0;

/** `f()`, unless lookups nest too deep or one lookup has taken too many steps. */
function nested<T>(f: () => T | undefined): T | undefined {
  if (depth === 0) steps = 0;
  if (depth === MAX_DEPTH || steps === MAX_STEPS) return undefined;
  depth++;
  steps++;
  try {
    return f();
  } finally {
    depth--;
  }
}

/** What a typing no declaration has gives: what a constructor or `me` does. */
const given = (site: Place, typing: Typing): Typed => ({ typing, site, base: 0, at: undefined });

/** The name of the class or interface around the place, lower-cased. */
const ownerKey = (place: Place) => place.owner?.label.toLowerCase();

/** The place at `at` of a class's declarations: its scope, those it inherits from, the global one. */
const classSite = (place: Place, info: ClassInfo, at: number): Place => ({
  tree: place.tree,
  doc: place.doc,
  global: place.global,
  owner: info,
  pos: info.from + at,
});

const classBlock = (place: Place, info: ClassInfo): Block => ({
  scope: classScope(place, info),
  from: info.from,
});

/** The typing of `key` in a scope: a data object's or a type's, for a class a reference to it. */
function typingIn({ types, data }: Block['scope'], key: string, kind: Among): Typing | undefined {
  if (kind === 'class') return { ref: key };
  return (kind === 'type' ? types : data).get(key);
}

/**
 * What `key` is in a block around the place that declares it. An alias (`ALIASES a FOR lif~m`) is
 * a name of its own, typed as what it stands for, and a method as what it returns.
 */
function foundIn(place: Place, block: Block, key: string, kind: Among): Found | undefined {
  const { scope, from } = block;
  const declared = scope.declared[kind === 'call' ? 'data' : kind].get(key);
  if (declared === undefined) return undefined;
  const at = from + declared;
  // Its typing's names are read where it is declared: a later declaration does not retype it.
  const site = { ...place, pos: at };
  const own = { typing: typingIn(scope, key, kind), site, base: from };
  return { ...(standsFor(site, scope, key, kind) ?? own), at };
}

/** What a declared name stands for: a method for what it returns, an alias for its target. */
function standsFor(
  place: Place,
  { aliases }: Block['scope'],
  key: string,
  kind: Among,
): Found | undefined {
  if (kind === 'call') return returned(place, key);
  const target = aliases.get(key);
  return target === undefined ? undefined : resolveText(place, target, kind);
}

/** The RETURNING parameter of the method `key` of the class around the place. */
function returned(place: Place, key: string): Found | undefined {
  const method = methodIn(place, ownerKey(place), key);
  const returning = method?.parameters.returning;
  return returning === undefined ? undefined : parameterIn(place, method, returning);
}

/** The parameter `key` of a method, as the class or interface that declares it gives it. */
export function parameterIn(
  place: Place,
  method: MethodAt | null | undefined,
  key: string,
): Found | undefined {
  const at = method?.parameters.declared.get(key);
  if (!method || at === undefined) return undefined;
  const { info, parameters } = method;
  const site = classSite(place, info, at);
  return { typing: parameters.data.get(key), site, base: info.from, at: site.pos };
}

/** The global name `key`. */
function globalName(place: Place, key: string, kind: Namespace): Found | undefined {
  const { tree, doc, global } = place;
  const at = global.declared[kind].get(key);
  if (at === undefined) return undefined;
  const typing = typingIn(global, key, kind);
  const base = (typing && global.bases.get(typing)) ?? 0;
  return { typing, site: { tree, doc, global, pos: at }, base, at };
}

/** Whether `key` (lower case) is visibly declared in `namespace` at `place` (local, class, global). */
export const hasVisibleName = (place: Place, key: string, namespace: 'type' | 'data'): boolean =>
  lookupIn(place, key, namespace) !== undefined;

/** The name `key` as code at the place sees it, in the namespaces of its kind: see lookupIn. */
function lookup(place: Place, key: string, kind: Kind): Found | undefined {
  const binder =
    kind === 'data' ? findExpressionBinder(place.tree, place.pos, key, place.doc) : null;
  if (binder) {
    const { at, source } = binder;
    const site = placeAt(place.tree, source?.resolveAt ?? at, place.doc);
    return { typing: source?.typing, site, base: 0, at };
  }
  for (const among of LOOKUP[kind]) {
    const found = lookupIn(place, key, among);
    if (found) return found;
  }
  return undefined;
}

/**
 * The name `key` in one namespace as code at the place sees it: the procedure's own, the method's
 * parameters, the class's members and those of the classes it inherits from, the global names. A
 * nearer name hides a farther one. A call names a method of the class: no other name hides it.
 */
function lookupIn(place: Place, key: string, kind: Among): Found | undefined {
  if (kind === 'call') return ownMember(place, key, kind);
  const { local } = place;
  if (local && localDeclared(place, key, kind) !== undefined)
    return foundIn(place, local, key, kind);
  const parameter = kind === 'data' ? parameterIn(place, methodAt(place), key) : undefined;
  return parameter ?? ownMember(place, key, kind) ?? globalName(place, key, kind);
}

/** The class or interface `key` itself: before `=>` or `~`. */
const classNamed = (place: Place, key: string): Found => ({
  ...given(place, { ref: key }),
  at: place.global.declared.class.get(key),
});

/**
 * A member `key` of the class around the place or of one it inherits from, that code there sees
 * by its name alone (`sees`): one it does not see hides no farther name.
 */
function ownMember(place: Place, key: string, kind: Among): Found | undefined {
  for (const info of lineage(place, ownerKey(place))) {
    const member = memberNamed(place, info, key);
    if (member && !sees(place, info, member)) continue;
    const site = classSite(place, info, 0);
    const found = foundIn(site, classBlock(place, info), key, kind);
    if (found) return found;
  }
  return undefined;
}

/**
 * A member of a class or interface `ref` or the classes it inherits from, in its kind's
 * namespaces, if code at `viewer` may access it (`visible`): through a reference also an
 * instance member from a static method.
 */
function classMember(viewer: Place, ref: string, link: Link, kind: Kind): Found | undefined {
  const [key, how] = called(link.name, kind);
  for (const info of lineage(viewer, ref)) {
    const member = memberNamed(viewer, info, key);
    if (!member) continue;
    if (!visible(viewer, info, member) || (link.statics && !member.isStatic)) return undefined;
    const site = classSite(viewer, info, 0);
    for (const among of LOOKUP[how]) {
      const found = foundIn(site, classBlock(viewer, info), key, among);
      if (found) return found;
    }
  }
  return undefined;
}

/** A name in a chain without its row and call markers (`get` of `get( )[ ]`), and its kind. */
function called(part: string, kind: Kind): [string, Kind] {
  let name = part;
  while (name.endsWith(ROW)) name = name.slice(0, -ROW.length);
  return name.endsWith(CALL) ? [name.slice(0, -CALL.length), 'call'] : [name, kind];
}

// Constructor operators that give a reference to their type, the others a value of it.
const REFERRING = new Set(['new', 'cast', 'ref']);

/**
 * What a chain's first name gives: `me`, `super`, a class before `=>` / `~`, a constructor
 * (`new lcl( )`), a call (`get( )`) or a name.
 */
function start(
  place: Place,
  part: string,
  after: string | undefined,
  kind: Kind,
): Found | undefined {
  if (after === '=>' || after === '~') return classNamed(place, part);
  const [name, how] = called(part, kind);
  const [operator = '', type] = name.split(' ');
  if (type !== undefined) return given(place, REFERRING.has(operator) ? { ref: type } : { type });
  if (name !== 'me' && name !== 'super') {
    const found = lookup(place, name, how);
    // The obsolete `TYPE s-comp` names a data object's component.
    return found ?? (how === 'type' && after === '-' ? lookup(place, name, 'data') : undefined);
  }
  const ref = name === 'me' ? ownerKey(place) : place.owner?.parent;
  // A static method runs without an instance.
  return ref === undefined || inStaticMethod(place) ? undefined : given(place, { ref });
}

/** The class or interface a typing refers to, if the document defines it. */
function classOf({ typing, site }: Typed): string | undefined {
  const { ref, refData } = typing;
  return ref !== undefined && !refData && site.global.classes.has(ref) ? ref : undefined;
}

/** The data a data reference points to: `lr->*`. */
function dereference({ typing, site }: Typed): Typed | undefined {
  const { ref, refData } = typing;
  return ref === undefined ? undefined : given(site, refData ? { like: ref } : { type: ref });
}

/** A component of a structure, its own or one an INCLUDE takes over (`RENAMING WITH SUFFIX`). */
function component({ typing, site, base }: Typed, name: string): Found | undefined {
  const own = typing.components?.get(name);
  if (own) return { typing: own, site, base, at: own.at === undefined ? undefined : base + own.at };
  for (const include of typing.includes ?? []) {
    if (!name.endsWith(include.suffix.toLowerCase())) continue;
    const bare = name.slice(0, name.length - include.suffix.length);
    const found = nested(() => {
      const included = resolve(given(site, include.typing));
      return included && component(included, bare);
    });
    if (found) return found;
  }
  return undefined;
}

/**
 * The interface `key` before `~` after what the chain before it gives (`obj->lif~m`): only one
 * that the class or interface it gives implements where the viewer sees it, if the document
 * tells.
 */
function interfaceOf(viewer: Place, left: Found, key: string): Found | undefined {
  const resolved = resolve(left);
  const ref = resolved && classOf(resolved);
  return ref === undefined || implementsInterface(viewer, ref, key)
    ? classNamed(left.site, key)
    : undefined;
}

/** What a link gives after what the chain before it gives (`left`), to code at `viewer`. */
function step(viewer: Place, left: Found, link: Link, kind: Kind): Found | undefined {
  if (link.after === '~') return interfaceOf(viewer, left, link.name);
  const resolved = resolve(left);
  if (!resolved) return undefined;
  const [name] = called(link.name, kind);
  if (link.selector === '-') return component(resolved, name);
  const ref = classOf(resolved);
  if (ref !== undefined) return classMember(viewer, ref, link, kind);
  // A data reference: `lr->*` is what it points to, `lr->comp` a component of that.
  const target = dereference(resolved);
  if (name === '*') return target;
  const line = resolve(target);
  return line && component(line, name);
}

/**
 * What a chain of names and selectors gives at the place, as partsOf splits its text, lower case
 * (a selector last: what the chain before it gives).
 */
export function resolvePath(place: Place, path: readonly string[], kind: Kind): Found | undefined {
  return nested(() => {
    let found = start(place, path[0] ?? '', path[1], kind);
    let statics = false;
    for (let i = 2; found && i < path.length; i += 2) {
      const selector = path[i - 1];
      if (selector !== '~') statics = selector === '=>';
      const link = { selector, name: path[i] ?? '', after: path[i + 1], statics };
      found = step(place, found, link, kind);
    }
    return found;
  });
}

const resolveText = (place: Place, text: string, kind: Kind): Found | undefined =>
  resolvePath(place, partsOf(text), kind);

/**
 * Follows `type` and `like` to the last typing the document tells: a class or components, or a
 * name it does not declare, which a type outside it may have.
 */
function follow(found: Found | undefined): Typed | undefined {
  return nested(() => {
    const seen = new Set<Typing>();
    for (let next = found; next?.typing && !seen.has(next.typing);) {
      const last = next as Typed;
      const { like, type, externalType } = last.typing;
      seen.add(last.typing);
      const path = like ?? type;
      if (path === undefined || externalType) return last;
      next = resolveText(last.site, path, like === undefined ? 'type' : 'data');
      // Not its own declaration: `TYPES mara TYPE mara` names a type outside the document.
      if (!next || next.typing === last.typing) return last;
    }
    return undefined;
  });
}

/** What `found` is, if the document tells: a class, interface or data it refers to, or a structure. */
export function resolve(found: Found | undefined): Typed | undefined {
  const last = follow(found);
  return last?.typing.ref === undefined && !last?.typing.components ? undefined : last;
}

/**
 * What the selector that ends a chain selects from: a class or interface, a structure (after `->`
 * the one a data reference points to), or a type the document does not declare.
 */
function beforeSelector(place: Place, path: readonly string[], kind: Kind): Typed | undefined {
  const left = follow(resolvePath(place, path, kind));
  if (!left || path.at(-1) !== '->' || classOf(left) !== undefined) return left;
  return follow(dereference(left));
}

/**
 * The name of the type at the end of a chain that the document does not declare (`ls-` where
 * `DATA ls TYPE mara` -> `'mara'`, `lr->` / `lr->*-` where `DATA lr TYPE REF TO mara` ->
 * `'mara'`), or undefined if the document resolves or does not type it.
 */
export function terminalTypeName(
  place: Place,
  path: readonly string[],
  kind: 'type' | 'data' = 'data',
): string | undefined {
  const parts = path.map((part) => part.toLowerCase());
  // A bare type name is no data object, though `TYPE s-comp` may name one's component.
  if (kind === 'type' && parts.length === 2 && !hasVisibleName(place, parts[0] ?? '', kind))
    return undefined;
  const typing = beforeSelector(place, parts, kind)?.typing;
  return typing?.type ?? typing?.like;
}

/** The labels of a structure's components, those INCLUDE takes over in its place. */
function componentLabels({ typing, site }: Typed): string[] {
  const own = [...(typing.components?.values() ?? [])].map(({ label }) => label);
  const labels: string[] = [];
  let taken = 0;
  for (const include of typing.includes ?? []) {
    labels.push(...own.slice(taken, include.index));
    taken = include.index;
    const included = nested(() => {
      const target = resolve(given(site, include.typing));
      return target && componentLabels(target);
    });
    for (const label of included ?? []) labels.push(label + include.suffix);
  }
  return [...labels, ...own.slice(taken)];
}

/**
 * A class or interface and the interfaces it implements, itself, by a class it inherits from or
 * by an interface that composes them: each with the classes it inherits from. Unless `all`, only
 * interfaces listed in a section that code at the place sees.
 */
function composed(place: Place, root: string, all = false): [string, ClassInfo[]][] {
  const found: [string, ClassInfo[]][] = [];
  const names = new Set([root]);
  // Iterating a set also visits the names added meanwhile, each once.
  for (const name of names) {
    const chain = lineage(place, name);
    found.push([name, chain]);
    const interfaces = chain.flatMap((info) =>
      classScope(place, info).interfaces.filter((listed) => all || visible(place, info, listed)),
    );
    for (const listed of interfaces) names.add(listed.name);
  }
  return found;
}

/**
 * Whether a class or interface implements the interface `key` where the viewer sees it, itself or
 * by one it inherits from or composes. One the document does not define, or whose superclass it
 * does not, may.
 */
function implementsInterface(viewer: Place, ref: string, key: string): boolean {
  for (const [name, chain] of composed(viewer, ref)) {
    const parent = chain.at(-1)?.parent;
    if (!chain.length || (parent !== undefined && !viewer.global.classes.has(parent))) return true;
    if (name === key && name !== ref) return true;
  }
  return false;
}

/**
 * Whether code at the place sees a member `info` declares: a public one anywhere, a protected one
 * in the class and its subclasses, a private one in the class; any in friends and their subclasses.
 */
function visible(place: Place, info: ClassInfo, member: Pick<Member, 'visibility'>): boolean {
  if (member.visibility === 'public') return true;
  const own = lineage(place, ownerKey(place));
  if (own[0] === info || (member.visibility === 'protected' && own.includes(info))) return true;
  return befriended(place, info);
}

/** Whether `info` names as a friend a class around the place, one it inherits from or an interface. */
function befriended(place: Place, { friends }: ClassInfo): boolean {
  const root = ownerKey(place);
  if (!friends.length || root === undefined) return false;
  for (const [name, chain] of composed(place, root, true)) {
    if ([name, ...chain.map(({ label }) => label.toLowerCase())].some((n) => friends.includes(n)))
      return true;
  }
  return false;
}

/**
 * Whether code at the place sees a member of its class, or of one that class inherits from, by
 * the member's name alone: one it may access (`visible`), in a static method (CLASS-METHODS) only
 * a static one, in the class's definition one declared before (`DATA foo LIKE foo` reads another
 * foo). Lookups and completion of a name alone both follow it.
 */
export function sees(place: Place, info: ClassInfo, member: Member): boolean {
  if (!visible(place, info, member) || (!member.isStatic && inStaticMethod(place))) return false;
  // Implementations follow their definition: they see all of it.
  return info.from + visibleFrom(classScope(place, info), member.at) < place.pos;
}

/** Whether the method around the place is declared with CLASS-METHODS. */
export function inStaticMethod(place: Place): boolean {
  const name = methodName(place);
  return name !== null && memberOf(place, ...name)?.isStatic === true;
}

/** The member `key` of a class or interface or of the nearest class it inherits from. */
function memberOf(place: Place, owner: string | undefined, key: string): Member | undefined {
  for (const info of lineage(place, owner)) {
    const member = memberNamed(place, info, key);
    if (member) return member;
  }
  return undefined;
}

/** The member `key` (lower case) a class or interface declares, see declaredMembers. */
function memberNamed(place: Place, info: ClassInfo, key: string): Member | undefined {
  const { members, aliases } = classScope(place, info);
  const member = members.get(key);
  const [owner, name] = aliases.get(key)?.split('~') ?? [];
  if (!member || name === undefined) return member;
  const target = nested(() => memberOf(place, owner, name));
  if (!target) return member;
  const option = { ...target.option, label: member.option.label };
  return { ...member, option, isStatic: target.isStatic };
}

/**
 * The members a class or interface declares, an alias with the kind of what it stands for (a
 * static method, an attribute, a constant) and its own name and section.
 */
export const declaredMembers = (place: Place, info: ClassInfo): Member[] =>
  [...classScope(place, info).members.keys()].flatMap((key) => memberNamed(place, info, key) ?? []);

/**
 * Whether a member can follow a selector: none reaches an event (RAISE EVENT and SET HANDLER name
 * it alone), and only a static one a type or, after `=>`, any other member.
 */
const selectable = ({ option, isStatic }: Member, statics: boolean): boolean =>
  option.type !== 'event' && (statics ? isStatic : option.type !== 'type');

/** The members of a class or interface the place sees and those it inherits; interfaces' as `zif~name`. */
function classMembers(place: Place, root: string, statics: boolean): Completion[] {
  const options: Completion[] = [];
  for (const [name, chain] of composed(place, root)) {
    const members = chain.flatMap((info) =>
      declaredMembers(place, info).filter(
        (member) => selectable(member, statics) && visible(place, info, member),
      ),
    );
    const prefix = name === root ? '' : `${chain[0]?.label}~`;
    for (const { option } of members) options.push({ ...option, label: prefix + option.label });
  }
  return options;
}

/** Leaves out options named like an earlier one, in any case. */
function distinct(options: Completion[]): Completion[] {
  const seen = new Set<string>();
  return options.filter(({ label }) => {
    const { size } = seen;
    return seen.add(label.toLowerCase()).size > size;
  });
}

/**
 * The options after a selector chain (`lo->`, `zcl=>`, `ls-sub-`, `zif~`, `lr->`, `lr->*-`):
 * members of a class or interface the document defines, or components of a structure it types.
 * Null if it does not tell.
 */
export function membersAfter(place: Place, path: readonly string[]): Completion[] | null {
  const parts = path.map((part) => part.toLowerCase());
  const selector = parts.at(-1);
  const left = beforeSelector(place, parts, 'data');
  const ref = left && classOf(left);
  if (ref !== undefined && selector !== '-') {
    const statics = parts.findLast((part) => /^(?:->|=>|-)$/u.test(part)) === '=>';
    return distinct(classMembers(place, ref, statics));
  }
  if (!left?.typing.components || (selector !== '-' && selector !== '->')) return null;
  return distinct(componentLabels(left).map((label) => ({ label, type: 'property' })));
}
