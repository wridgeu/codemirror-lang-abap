// What the names of a document give. A name alone is looked up where it stands: the procedure, the
// method's parameters, the class and those it inherits from, then the global scope. A name after
// a selector (`lo->attr-comp`, `lcl=>ty`, `lif~m`, `lr->*`) is looked up in what the chain before
// it gives: a class's members or a structure's components, whose own type names are looked up
// where they are declared. A call in a chain (`lcl=>create( )->get( )-comp`, `NEW lcl( )->run`)
// gives its method's RETURNING parameter. Completion and references.ts read names through it.
import type { Completion } from '@codemirror/autocomplete';

import { CALL, partsOf, ROW } from './chains.ts';
import type {
  ClassInfo,
  Declaration,
  Member,
  Namespace,
  Parameters,
  Visibility,
} from './declarations.ts';
import { findBinder } from './resolve-binders.ts';
import { classScope, definitionOf, lineage, outside, type Place, placeAt } from './scope.ts';
import type { Typing } from './typing.ts';

/** The names a name is looked up among: those of a namespace, or the methods of a class. */
type Among = Namespace | 'call';

/**
 * What a name is looked up as: a data object, a type, a class or interface, a procedure (`PERFORM
 * f`), a method that is called, or a type or data object (`TYPE s-comp`, see start).
 */
export type Kind = Exclude<Among, 'macro'> | 'typeOrData';

// What a name is looked up among, by kind, in order: what it names where it stands, then what it
// may stand for there too (`IS INSTANCE OF c`, `STRUCTURE t`, a macro at a statement's start).
const LOOKUP: Record<Kind, readonly Among[]> = {
  data: ['data', 'class', 'type', 'macro'],
  type: ['type', 'class'],
  typeOrData: ['type', 'class', 'data'],
  call: ['call'],
  class: ['class'],
  procedure: ['procedure'],
};

/** What a name or chain gives. */
export interface Found {
  typing?: Typing | undefined;
  /** Where the names in the typing are looked up from. */
  site: Place;
  /** The start of the declaring name, if the document has it. */
  at?: number | undefined;
  /** The method or event, where a name is called. */
  method?: MethodAt | undefined;
}

/** A lookup whose typing is known. */
type Typed = Found & { typing: Typing };

/** A method or event with the class or interface that declares it. */
export interface MethodAt {
  info: ClassInfo;
  parameters: Parameters;
}

/** A name in a chain after a selector, and the selector after it, if any. */
interface Link {
  selector: string | undefined;
  name: string;
  after: string | undefined;
  /** See reaching. */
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

/** A declaration whose positions count from `base`, the names in its typing looked up there. */
function declared(place: Place, base: number, { at, typing }: Declaration): Found {
  const pos = base + at;
  // Its typing's names are read where it is declared: a later declaration does not retype it.
  return { typing, site: { ...place, pos }, at: pos };
}

/** What a class or interface declares. */
const declaredIn = (place: Place, info: ClassInfo, declaration: Declaration): Found =>
  declared(outside(place, info), info.from, declaration);

/**
 * A member, an alias (`ALIASES a FOR lif~m`) with the kind of what it stands for: a static
 * method, an attribute, a type. One the document does not tell stays an alias.
 */
function unaliased(place: Place, member: Member): Member {
  if (member.alias === undefined) return member;
  const [owner, key] = member.alias.split('~');
  const target = nested(() => membersNamed(place, owner, key!)[0]?.member);
  if (!target) return member;
  const { isStatic, alias } = target;
  const option = { ...target.option, label: member.option.label };
  return { ...member, option, isStatic, alias };
}

/** The members `key` (lower case) of a class or interface and those it inherits from, nearest first. */
const membersNamed = (place: Place, owner: string | undefined, key: string) =>
  lineage(place, owner).flatMap((info) => {
    const member = classScope(place, info).members.get(key);
    return member ? [{ info, member: unaliased(place, member) }] : [];
  });

/**
 * The method or event `key` of a class or interface or of those it inherits from, an alias as the
 * interface's method, a redefinition (which has no parameters of its own) as the superclass's.
 */
export function methodIn(
  place: Place,
  owner: string | undefined,
  key: string,
): MethodAt | undefined {
  for (const info of lineage(place, owner)) {
    const { alias, parameters } = classScope(place, info).members.get(key) ?? {};
    if (parameters?.names.size) return { info, parameters };
    if (alias === undefined) continue;
    const [target, name] = alias.split('~');
    return nested(() => methodIn(place, target, name!));
  }
  return undefined;
}

/**
 * What the procedure around the place is called as a method, lower case: its name, and the class
 * or interface that declares it (`METHOD zif~m` gives `m` and `zif`, `METHOD m` the class around
 * it).
 */
function methodName({ local, owner }: Place): { name: string; of: string | undefined } | undefined {
  if (!local) return undefined;
  const [first, second] = local.name.split('~');
  return second === undefined ? { name: first!, of: owner?.key } : { name: second, of: first };
}

/** The method around the place, as the class or interface that declares it gives it. */
export function methodAt(place: Place): MethodAt | undefined {
  const method = methodName(place);
  return method && methodIn(place, method.of, method.name);
}

/** The parameter `key` (lower case) of a method. */
export function parameterIn(
  place: Place,
  method: MethodAt | undefined,
  key: string,
): Found | undefined {
  const parameter = method?.parameters.names.get(key);
  return method && parameter && declaredIn(place, method.info, parameter);
}

/** What a member of a class or interface gives, a method that is called its RETURNING parameter. */
function memberFound(place: Place, info: ClassInfo, member: Member, isCalled: boolean): Found {
  const found = declaredIn(place, info, member);
  if (!isCalled) return found;
  const method = methodIn(place, info.key, member.option.label.toLowerCase());
  const returned =
    method?.parameters.returning && declaredIn(place, method.info, method.parameters.returning);
  return { site: found.site, ...returned, at: found.at, method };
}

/** Whether `key` (lower case) is visibly declared in `namespace` at `place` (local, class, global). */
export const hasVisibleName = (place: Place, key: string, namespace: 'type' | 'data'): boolean =>
  lookupIn(place, key, namespace) !== undefined;

/** The name `key` as code at the place sees it, in the namespaces of its kind: see lookupIn. */
function lookup(place: Place, key: string, kind: Kind): Found | undefined {
  const { tree, doc, pos } = place;
  const binder = kind === 'data' ? findBinder(tree, pos, key, doc) : undefined;
  if (binder) {
    const { typing, site, at } = binder;
    return { typing, site: placeAt(tree, site, doc), at };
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
function lookupIn(place: Place, key: string, among: Among): Found | undefined {
  if (among === 'call') return ownMember(place, key, among);
  const { local, global } = place;
  const own = local?.scope.declared[among].get(key);
  // ABAP reads a procedure from the top: before its declaration a farther name counts.
  if (local && own && local.from + own.from < place.pos) return declared(place, local.from, own);
  const parameter = among === 'data' ? parameterIn(place, methodAt(place), key) : undefined;
  const nearer = parameter ?? ownMember(place, key, among);
  if (nearer) return nearer;
  const farthest = global.declared[among].get(key);
  return farthest && declared(outside(place), 0, farthest);
}

/** Whether a name alone, looked up among `among`, may name a member: types have their own names. */
function isAmong({ option, alias }: Member, among: Among): boolean {
  if (among === 'type') return option.type === 'type' || alias !== undefined;
  return (among === 'data' || among === 'call') && option.type !== 'type';
}

/**
 * A member `key` of the class around the place or of one it inherits from, that code there sees
 * by its name alone (`sees`): one it does not see hides no farther name.
 */
function ownMember(place: Place, key: string, among: Among): Found | undefined {
  const own = membersNamed(place, place.owner?.key, key).find(
    ({ info, member }) => isAmong(member, among) && sees(place, info, member),
  );
  return own && memberFound(place, own.info, own.member, among === 'call');
}

/**
 * The member `name` of a class or interface or of the classes it inherits from, if code at
 * `viewer` may access it (`visible`): through a reference also an instance member from a static
 * method.
 */
function classMember(viewer: Place, { key }: ClassInfo, link: Link, kind: Kind): Found | undefined {
  const [name, how] = called(link.name, kind);
  const [nearest] = membersNamed(viewer, key, name);
  if (!nearest) return undefined;
  const { info, member } = nearest;
  if (!visible(viewer, info, member) || (link.statics && !member.isStatic)) return undefined;
  return memberFound(viewer, info, member, how === 'call');
}

/** A name in a chain without its row and call markers (`get` of `get( )[ ]`), and its kind. */
function called(part: string, kind: Kind): [string, Kind] {
  let name = part;
  while (name.endsWith(ROW)) name = name.slice(0, -ROW.length);
  return name.endsWith(CALL) ? [name.slice(0, -CALL.length), 'call'] : [name, kind];
}

/** The class or interface `key` itself: before `=>` or `~`. */
const classNamed = (place: Place, key: string): Found => ({
  typing: { ref: key },
  site: place,
  at: place.global.declared.class.get(key)?.at,
});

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
  const [operator, type] = name.split(' ');
  if (type !== undefined)
    return { typing: REFERRING.has(operator!) ? { ref: type } : { type }, site: place };
  if (name === 'me' || name === 'super') {
    const ref = name === 'me' ? place.owner?.key : place.owner?.parent;
    // A static method runs without an instance.
    return inStaticMethod(place) ? undefined : { typing: { ref }, site: place };
  }
  // The obsolete `TYPE s-comp` names a data object's component.
  return lookup(place, name, how === 'type' && after === '-' ? 'typeOrData' : how);
}

/** The class or interface a typing refers to, if the document defines it. */
const classOf = ({ typing: { ref, refData }, site }: Typed): ClassInfo | undefined =>
  refData ? undefined : definitionOf(site, ref);

/** The data a data reference points to: `lr->*`. Nothing is known of what others would point to. */
const dereference = ({ typing: { ref, refData }, site }: Typed): Found => ({
  typing: refData ? { like: ref } : { type: ref },
  site,
});

/** A component of a structure, its own or one an INCLUDE takes over (`RENAMING WITH SUFFIX`). */
function component(structure: Typed | undefined, name: string): Found | undefined {
  if (!structure) return undefined;
  const { typing, site, at } = structure;
  const parts = typing.components ?? [];
  for (const part of parts) {
    if ('include' in part || part.label.toLowerCase() !== name) continue;
    // Those of a range table are declared nowhere.
    return {
      typing: part.typing,
      site,
      at: at !== undefined && part.at !== undefined ? at + part.at : undefined,
    };
  }
  for (const part of parts) {
    if (!('include' in part) || !name.endsWith(part.suffix.toLowerCase())) continue;
    const bare = name.slice(0, name.length - part.suffix.length);
    const found = nested(() => component(resolve({ typing: part.include, site }), bare));
    if (found) return found;
  }
  return undefined;
}

/** What a link gives after what the chain before it gives (`left`), to code at `viewer`. */
function step(viewer: Place, left: Found | undefined, link: Link, kind: Kind): Found | undefined {
  const resolved = resolve(left);
  if (link.after === '~') {
    // The interface of `obj->lif~m`, unless the document tells that `obj` does not implement it.
    const info = resolved && classOf(resolved);
    if (info && !implementsInterface(viewer, info, link.name)) return undefined;
    return classNamed(viewer, link.name);
  }
  if (!resolved) return undefined;
  const [name] = called(link.name, kind);
  if (link.selector === '-') return component(resolved, name);
  const info = classOf(resolved);
  if (info) return classMember(viewer, info, link, kind);
  // A data reference: `lr->*` is what it points to, `lr->comp` a component of that.
  const target = dereference(resolved);
  return name === '*' ? target : component(resolve(target), name);
}

/**
 * The selector that reaches the member behind the one at `i` of a path: that one, in `lcl=>lif~` the
 * `=>`, which reaches only static members, and none in `lif~`.
 */
const reaching = (path: readonly string[], i: number): string | undefined =>
  path[path[i] === '~' ? i - 2 : i];

/**
 * What a chain of one or more names and the selectors between them gives at the place, as partsOf
 * splits its text, lower case (a selector last: what the chain before it gives).
 */
export function resolvePath(place: Place, path: readonly string[], kind: Kind): Found | undefined {
  return nested(() => {
    const [first, next] = path;
    let found = start(place, first!, next, kind);
    for (let i = 1; i + 1 < path.length; i += 2) {
      const link = {
        selector: path[i],
        name: path[i + 1]!,
        after: path[i + 2],
        statics: reaching(path, i) === '=>',
      };
      found = step(place, found, link, kind);
    }
    return found;
  });
}

const isTyped = (found: Found | undefined): found is Typed => found?.typing !== undefined;

/**
 * Follows `type` and `like` to the last typing the document tells: a class or components, or a
 * name it does not declare, which a type outside it may have. Undefined for declarations that name
 * each other in a circle.
 */
function follow(found: Found | undefined): Typed | undefined {
  return nested(() => {
    const seen = new Set<Typing>();
    for (let last = found; isTyped(last) && !seen.has(last.typing);) {
      const { typing, site } = last;
      const { like, type, externalType } = typing;
      seen.add(typing);
      const name = like ?? type;
      if (name === undefined || externalType) return last;
      const next = resolvePath(site, partsOf(name), like === undefined ? 'type' : 'data');
      // Not its own declaration: `TYPES mara TYPE mara` names a type outside the document.
      if (!next || next.typing === typing) return last;
      last = next;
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
  if (!left || classOf(left)) return left;
  const selector = path.at(-1);
  // Only classes and interfaces have static members.
  if (selector === '=>') return undefined;
  return selector === '->' ? follow(dereference(left)) : left;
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
  if (kind === 'type' && parts.length === 2 && !hasVisibleName(place, parts[0]!, kind))
    return undefined;
  const typing = beforeSelector(place, parts, kind)?.typing;
  return typing?.type ?? typing?.like;
}

/** The labels of a structure's components, those INCLUDE takes over in its place. */
const componentLabels = ({ typing, site }: Typed): string[] =>
  (typing.components ?? []).flatMap((part) => {
    if ('label' in part) return [part.label];
    const labels = nested(() => {
      const included = resolve({ typing: part.include, site });
      return included && componentLabels(included);
    });
    return (labels ?? []).map((label) => label + part.suffix);
  });

/** The names of a class and of the classes it inherits from, also one the document does not define. */
const ancestry = (place: Place, key: string): string[] => [
  key,
  ...lineage(place, key).flatMap(({ parent }) => parent ?? []),
];

/**
 * The names of the interfaces a class or interface implements, itself, by a class it inherits
 * from or by an interface that composes them. Unless `all`, only interfaces listed in a section
 * that code at the place sees.
 */
function interfacesOf(place: Place, key: string, all = false): string[] {
  const names = new Set([key]);
  // Iterating a set also visits the names added meanwhile, each once.
  for (const composing of names) {
    const listed = lineage(place, composing).flatMap((info) =>
      classScope(place, info).interfaces.filter((one) => all || visible(place, info, one)),
    );
    for (const { name } of listed) names.add(name);
  }
  // Not itself, also where interfaces compose each other.
  return [...names].slice(1);
}

/**
 * Whether a class or interface implements the interface `key` where the viewer sees it. One that
 * inherits from or implements something the document does not define may.
 */
function implementsInterface(viewer: Place, info: ClassInfo, key: string): boolean {
  const interfaces = interfacesOf(viewer, info.key);
  return (
    interfaces.includes(key) ||
    [...ancestry(viewer, info.key), ...interfaces].some((name) => !definitionOf(viewer, name))
  );
}

/**
 * Whether code at the place sees a member `info` declares: a public one anywhere, a protected one
 * in the class and its subclasses, a private one in the class; any in friends and their subclasses.
 */
function visible(
  place: Place,
  info: ClassInfo,
  { visibility }: { visibility: Visibility },
): boolean {
  const { owner } = place;
  if (visibility === 'public' || owner === info) return true;
  if (!owner) return false;
  if (visibility === 'protected' && lineage(place, owner.key).includes(info)) return true;
  if (!info.friends.length) return false;
  // A friend is a class, or an interface that friends implement.
  const kin = new Set([...ancestry(place, owner.key), ...interfacesOf(place, owner.key, true)]);
  return info.friends.some((name) => kin.has(name));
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
  return info.from + member.from < place.pos;
}

/** Whether the method around the place is declared with CLASS-METHODS. */
export function inStaticMethod(place: Place): boolean {
  const method = methodName(place);
  return !!method && membersNamed(place, method.of, method.name)[0]?.member.isStatic === true;
}

/** The members a class or interface declares, an alias with the kind of what it stands for. */
export const declaredMembers = (place: Place, info: ClassInfo): Member[] =>
  [...classScope(place, info).members.values()].map((member) => unaliased(place, member));

/**
 * Whether a member can be reached by `selector` (see reaching): an event only by none (`RAISE EVENT
 * lif~ev`), a type not by `->`.
 */
function selectable({ option: { type }, isStatic }: Member, selector: string | undefined): boolean {
  if (type === 'event') return selector === undefined;
  return type === 'type' ? selector !== '->' : isStatic || selector !== '=>';
}

const prefixed = (option: Completion, prefix: string): Completion => ({
  ...option,
  label: prefix + option.label,
});

/**
 * The members of a class or interface the place sees after `path`, those it inherits and, unless the
 * path ends in an interface's name (`lif~`), those of its interfaces as `zif~name`.
 */
function classMembers(place: Place, { key }: ClassInfo, path: readonly string[]): Completion[] {
  const selector = reaching(path, path.length - 1);
  const offered = (info: ClassInfo, prefix = '') =>
    declaredMembers(place, info)
      .filter((member) => selectable(member, selector) && visible(place, info, member))
      .map(({ option }) => prefixed(option, prefix));
  const own = lineage(place, key).flatMap((info) => offered(info));
  if (path.at(-1) === '~') return own;
  const interfaces = interfacesOf(place, key).flatMap((name) => lineage(place, name));
  return [...own, ...interfaces.flatMap((info) => offered(info, `${info.label}~`))];
}

/** Leaves out options named like an earlier one, in any case. */
export function distinct(options: readonly Completion[]): Completion[] {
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
  const left = beforeSelector(place, parts, 'data');
  const info = left && classOf(left);
  if (info && parts.at(-1) !== '-') return distinct(classMembers(place, info, parts));
  if (!left?.typing.components) return null;
  return distinct(componentLabels(left).map((label) => ({ label, type: 'property' })));
}
