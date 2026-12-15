// What the names of a document refer to. A name alone is looked up where it stands: the
// procedure, the method's parameters, the class and those it inherits from, then the global
// scope. A name after a selector (`lo->attr-comp`, `lcl=>ty`, `lif~m`, `lr->*`) is looked up in
// what the chain before it gives: a class's members or a structure's components, whose own type
// names are looked up where they are declared. A call in a chain (`lcl=>create( )->get( )-comp`,
// `NEW lcl( )->run`) gives its method's RETURNING parameter. Completion after a selector,
// occurrence highlighting and hover read names through it.
import type { Completion } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { EditorState, StateCommand, Text } from '@codemirror/state';
import { IterMode, type SyntaxNode, type Tree } from '@lezer/common';

import {
  CONSTRUCTORS,
  DEFINITIONS,
  KEYWORD,
  NAME_TOKENS,
  nameFrom,
  PROCEDURES,
  SELECTORS,
} from './nodes.ts';
import {
  afterOperand,
  chainEnd,
  chainOf,
  chainStart,
  type ClassInfo,
  classScope,
  constructed,
  emptyScope,
  globalPart,
  headerName,
  headerNamespace,
  isTableIndex,
  isWord,
  lineage,
  localDeclared,
  lowerText,
  type Member,
  type MethodAt,
  methodAt,
  methodIn,
  methodName,
  NAMESPACES,
  type Namespace,
  openingName,
  operandEnd,
  type Place,
  placeAt,
  type Include,
  type Scope,
  scopeOf,
  type Typing,
  visibleFrom,
} from './scope.ts';
import { nextOf, prevOf } from './siblings.ts';

/**
 * What a name is looked up as: a data object, a type, a class or interface, a procedure (`PERFORM
 * f`), or a method a call returns from.
 */
type Kind = Namespace | 'call';

// The namespaces a name is looked up in, by kind, in order: the one where it stands names, then
// those it may stand for there too (`CATCH cx` and `INHERITING FROM c` name a class where data
// may stand, the obsolete `TYPE s-comp` a data object).
const LOOKUP: Record<Kind, readonly Namespace[]> = {
  data: ['data', 'class', 'type'],
  type: ['type', 'class', 'data'],
  call: ['data'],
  class: ['class'],
  procedure: ['procedure'],
};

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
export const SELECTOR_PATTERN = /(->|=>|~|-)/u;
// How a chain's text writes a call or table expression: `create( )`, `tab[ ]`.
const CALL = '( )';
const ROW = '[ ]';
// Constructor operators a chain may start with: `NEW lcl( )->`, `CAST lif( ref )->`.
const CONSTRUCTOR = /^(?:new|cast) /u;
// Following typings through more nested lookups than this means a cycle (`TYPES a TYPE a-b`).
const MAX_DEPTH = 24;
// Hard cap on nested resolution steps per top-level lookup to bound adversarial type/include graphs.
const MAX_RESOLVE_STEPS = 4096;
let depth = 0;
let depthLimitHits = 0;
let budgetLimitHits = 0;

interface TraversalState {
  activeComponents: Set<Typing>;
  missedComponents: Map<Typing, Map<string, number>>;
  activeLabels: Set<Typing>;
  labelMemo: Map<Typing, LabelMemo>;
  steps: number;
}

let activeTraversal: TraversalState | undefined;

const createTraversal = (): TraversalState => ({
  activeComponents: new Set(),
  missedComponents: new Map(),
  activeLabels: new Set(),
  labelMemo: new Map(),
  steps: 0,
});

const traversalOf = (): TraversalState => activeTraversal ?? createTraversal();

/** `f()`, unless lookups are nested too deep or exceed the per-request step budget. */
function nested<T>(f: () => T | undefined): T | undefined {
  const top = depth === 0;
  const state = top ? (activeTraversal = createTraversal()) : activeTraversal!;
  if (depth > MAX_DEPTH || state.steps >= MAX_RESOLVE_STEPS) {
    if (state.steps >= MAX_RESOLVE_STEPS) budgetLimitHits++;
    else depthLimitHits++;
    if (top) activeTraversal = undefined;
    return undefined;
  }
  state.steps++;
  depth++;
  try {
    return f();
  } finally {
    depth--;
    if (top) activeTraversal = undefined;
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

/**
 * The typing of `key` in a scope's namespace: a data object's or a type's, a class's (a reference
 * to it), for a call its RETURNING parameter's.
 */
function typingIn(scope: Scope, key: string, kind: Kind, namespace: Namespace) {
  if (kind === 'call') {
    const method = scope.parameters.get(key);
    return method?.returning === undefined ? undefined : method.data.get(method.returning);
  }
  if (namespace === 'class') return { ref: key };
  return namespace === 'type' ? scope.types.get(key) : scope.data.get(key);
}

/**
 * What `key` is in a level that declares it in `namespace`. An alias (`ALIASES a FOR lif~m`) is
 * a name of its own, typed as what it stands for.
 */
function foundIn(level: Level, key: string, kind: Kind, namespace: Namespace): Found | undefined {
  const at = level.scope.declared[namespace].get(key);
  if (at === undefined) return undefined;
  const { base } = level;
  // Its typing's names are read where it is declared: a later declaration does not retype it.
  const site = { ...level.site, pos: base + at };
  const alias = level.scope.aliases.get(key);
  const target = alias === undefined ? undefined : resolvePath(site, alias, kind);
  if (target) return { ...target, at: base + at };
  return { typing: typingIn(level.scope, key, kind, namespace), site, base, at: base + at };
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

/** The global name `key` in `namespace`. */
function globalName(place: Place, key: string, kind: Kind, namespace: Namespace) {
  const { global } = place;
  const at = global.declared[namespace].get(key);
  if (at === undefined) return undefined;
  const typing = typingIn(global, key, kind, namespace);
  const site = { tree: place.tree, doc: place.doc, global };
  return { typing, site, base: (typing && global.bases.get(typing)) ?? 0, at };
}

/** Whether `key` (lower case) is visibly declared in `namespace` at `place` (local, class, global). */
export const hasVisibleName = (place: Place, key: string, namespace: 'type' | 'data'): boolean =>
  lookupIn(place, key, namespace, namespace) !== undefined;

/** The name `key` as code at the place sees it, in the namespaces of its kind: see lookupIn. */
function lookup(place: Place, key: string, kind: Kind): Found | undefined {
  if (kind === 'data' && place.pos !== undefined) {
    const binder = findExpressionBinder(place.tree, place.pos, key, place.doc);
    if (binder) {
      if (!binder.source) return undefined;
      return {
        typing: binder.source.typing,
        site: placeAt(place.tree, binder.source.resolveAt, place.doc),
        base: 0,
        at: binder.at,
      };
    }
  }
  for (const namespace of LOOKUP[kind]) {
    const found = lookupIn(place, key, kind, namespace);
    if (found) return found;
  }
  return undefined;
}

/**
 * The name `key` in `namespace` as code at the place sees it: the procedure's own, the method's
 * parameters, the class's members and those of the classes it inherits from, the global names. A
 * nearer name hides a farther one.
 */
function lookupIn(place: Place, key: string, kind: Kind, namespace: Namespace) {
  const { local } = place;
  // A call names a method: no local name hides it.
  const at = local && kind !== 'call' ? localDeclared(place, key, namespace) : undefined;
  if (local && at !== undefined)
    return foundIn({ scope: local, site: place, base: place.localFrom ?? 0 }, key, kind, namespace);
  const parameter = kind === 'data' && namespace === 'data' ? parameterOf(place, key) : undefined;
  if (parameter) return parameter;
  return ownMember(place, key, kind, namespace) ?? globalName(place, key, kind, namespace);
}

/** The class or interface `key` itself: before `=>` or `~`. */
function classNamed(place: Place, key: string): Found {
  const at = place.global.declared.class.get(key);
  return { typing: { ref: key }, site: place, base: 0, at };
}

/** For a redefined method with no own signature, its inherited RETURNING parameter's typing. */
function inheritedReturn(place: Place, info: ClassInfo, key: string, found: Found): Found {
  if (found.typing) return found;
  const method = methodIn(place, info.label.toLowerCase(), key);
  const returning = method?.parameters.returning;
  const typing = returning === undefined ? undefined : method?.parameters.data.get(returning);
  if (!method || !typing) return found;
  return { typing, site: classSite(place, method.info), base: method.info.from, at: found.at };
}

/**
 * A member of a class or interface `ref` or the classes it inherits from, in its kind's
 * namespaces, if code at `viewer` may access it (`visible`): through a reference also an
 * instance member from a static method.
 */
function classMember(
  viewer: Place,
  ref: string | undefined,
  [key, kind]: [string, Kind],
  staticOnly = false,
) {
  for (const namespace of LOOKUP[kind]) {
    for (const info of lineage(viewer, ref)) {
      const found = foundIn(classLevel(viewer, info), key, kind, namespace);
      if (!found) continue;
      const member = memberNamed(viewer, info, key);
      if (member && (!visible(viewer, info, member) || (staticOnly && !member.isStatic)))
        return undefined;
      return kind === 'call' ? inheritedReturn(viewer, info, key, found) : found;
    }
  }
  return undefined;
}

/**
 * A member `key` in `namespace` of the class around the place or of one it inherits from, that
 * code there sees by its name alone (`sees`): one it does not see hides no farther name.
 */
function ownMember(place: Place, key: string, kind: Kind, namespace: Namespace) {
  for (const info of lineage(place, ownerKey(place))) {
    const level = classLevel(place, info);
    if (!level.scope.declared[namespace].has(key)) continue;
    const member = memberNamed(place, info, key);
    if (!member || sees(place, info, member)) {
      const found = foundIn(level, key, kind, namespace);
      return found && kind === 'call' ? inheritedReturn(place, info, key, found) : found;
    }
  }
  return undefined;
}

/** Removes trailing `[ ]` table-expression markers (`tab[ ]` -> `tab`, `get( )[ ]` -> `get( )`). */
function stripRow(name: string): string {
  while (name.endsWith(ROW)) name = name.slice(0, -ROW.length);
  return name;
}

/** A link's name without its row/call markers (`get` of `get( )[ ]`), and the kind it is looked up as. */
function called(name: string, kind: Kind): [string, Kind] {
  const base = stripRow(name);
  return base.endsWith(CALL) ? [base.slice(0, -CALL.length), 'call'] : [base, kind];
}

/**
 * What a chain's first name gives: `me`, `super`, a class before `=>` / `~`, a constructor
 * (`new lcl( )`), a call (`get( )`) or a name.
 */
function start(place: Place, part: string, after: string, kind: Kind): Found | undefined {
  if (after === '=>' || after === '~') return classNamed(place, part);
  if (CONSTRUCTOR.test(part)) {
    const ref = called(part.replace(CONSTRUCTOR, ''), kind)[0];
    return { typing: { ref }, site: place, base: 0, at: undefined };
  }
  const [name, how] = called(part, kind);
  if (name !== 'me' && name !== 'super') return lookup(place, name, how);
  // A static method runs without an instance.
  if (inStaticMethod(place)) return undefined;
  const ref = name === 'me' ? ownerKey(place) : place.owner?.parent;
  return ref === undefined ? undefined : { typing: { ref }, site: place, base: 0, at: undefined };
}

/** The data a data reference points to: `lr->*`. */
function dereference(found: Resolved): Found | undefined {
  const { ref, refData } = found.typing;
  return ref === undefined ? undefined : resolvePath(found.site, ref, refData ? 'data' : 'type');
}

/** The class or interface a reference points to, if the document defines it: not a data reference. */
const classOf = (found: Resolved, place: Place): string | undefined => {
  const { ref, refData } = found.typing;
  return ref !== undefined && !refData && place.global.classes.has(ref) ? ref : undefined;
};

/** Searches `found`'s included structures for `name`, avoiding cycles and repeated misses. */
function componentInIncludes(found: Resolved, name: string): Found | undefined {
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

const recordMiss = (
  missed: Map<Typing, Map<string, number>>,
  typing: Typing,
  name: string,
  hits: number,
) => {
  let names = missed.get(typing);
  if (!names) missed.set(typing, (names = new Map()));
  const at = depthLimitHits === hits ? 0 : depth;
  const prev = names.get(name);
  if (prev === undefined || at < prev) names.set(name, at);
};

const isKnownMiss = (missed: Map<Typing, Map<string, number>>, typing: Typing, name: string) => {
  const at = missed.get(typing)?.get(name);
  if (at === undefined || depth < at) return false;
  if (at > 0) depthLimitHits++;
  return true;
};

/** A component of a structure, its own or one an INCLUDE takes over (`RENAMING WITH SUFFIX`). */
function component(found: Resolved, name: string): Found | undefined {
  const own = found.typing.components?.get(name);
  if (own) {
    const at = own.at === undefined ? undefined : found.base + own.at;
    return { typing: own, site: found.site, base: found.base, at };
  }
  const { activeComponents: seen, missedComponents: missed } = traversalOf();
  if (seen.has(found.typing) || isKnownMiss(missed, found.typing, name)) return undefined;
  seen.add(found.typing);
  const hits = depthLimitHits;
  let hit: Found | undefined;
  try {
    hit = componentInIncludes(found, name);
  } finally {
    seen.delete(found.typing);
  }
  if (!hit) recordMiss(missed, found.typing, name, hits);
  return hit;
}

/**
 * The interface `key` before `~` after what the chain before it gives (`obj->lif~m`): only one
 * that the class or interface it gives implements where the viewer sees it, if the document
 * tells.
 */
function interfaceOf(viewer: Place, left: Found, key: string): Found | undefined {
  const resolved = resolve(left);
  const ref = resolved && classOf(resolved, left.site);
  return ref === undefined || implementsInterface(viewer, ref, key)
    ? classNamed(left.site, key)
    : undefined;
}

/**
 * Whether a class or interface, or one it inherits from, implements the interface `key` in a
 * section the viewer sees, itself or by one it composes. One the document does not define, or
 * whose superclass it does not, may.
 */
function implementsInterface(viewer: Place, ref: string, key: string): boolean {
  const seen = new Set<string>();
  const work = [ref];
  while (work.length) {
    const current = work.pop()!;
    const chain = lineage(viewer, current);
    const last = chain.at(-1);
    if (!last || (last.parent !== undefined && !viewer.global.classes.has(last.parent))) {
      return true;
    }
    for (const name of visibleInterfaces(viewer, chain)) {
      if (name === key) return true;
      if (!seen.has(name)) {
        seen.add(name);
        work.push(name);
      }
    }
  }
  return false;
}

/** What a link gives after what the chain before it gives (`left`), to code at `viewer`. */
function step(
  viewer: Place,
  left: Found,
  link: Link & { staticOnly?: boolean },
  kind: Kind,
): Found | undefined {
  if (link.after === '=>') return classNamed(left.site, link.name);
  if (link.after === '~') return interfaceOf(viewer, left, link.name);
  const resolved = resolve(left);
  if (!resolved) return undefined;
  const [name, how] = called(link.name, kind);
  if (link.selector === '-') return component(resolved, name);
  if (resolved.typing.ref === undefined) return undefined;
  const ref = classOf(resolved, left.site);
  if (ref !== undefined)
    return classMember(viewer, ref, [name, how], link.staticOnly || link.selector === '=>');
  // A data reference: `lr->*` is what it points to, `lr->comp` a component of that.
  const target = dereference(resolved);
  if (name === '*') return target;
  const line = resolve(target);
  return line && component(line, name);
}

/**
 * What a chain of names and selectors gives at the place: `lo->ms-c1`, `lcl=>ty_s`, `lo->get(
 * )->x`, split at its selectors (a selector last: what the chain before it gives). Lower case.
 */
function resolvePath(place: Place, path: string | readonly string[], kind: Kind) {
  const parts = typeof path === 'string' ? path.split(SELECTOR_PATTERN) : path;
  return nested(() => {
    let found = start(place, parts[0] ?? '', parts[1] ?? '', kind);
    let staticOnly = false;
    for (let i = 2; found && i < parts.length; i += 2) {
      const selector = parts[i - 1] ?? '';
      if (selector === '=>') staticOnly = true;
      else if (selector !== '~') staticOnly = false;
      const link = {
        selector,
        name: parts[i] ?? '',
        after: parts[i + 1] ?? '',
        staticOnly,
      };
      found = step(place, found, link, kind);
    }
    return found;
  });
}

/** Follows `type` and `like` to a typing that tells a class or components, if the document does. */
function resolve(found: Found | undefined): Resolved | undefined {
  return nested(() => {
    for (let i = 0; found?.typing && i < MAX_DEPTH; i++) {
      const { typing } = found;
      if (typing.externalType) return undefined;
      if (typing.ref !== undefined || typing.components) return found as Resolved;
      const path = typing.like ?? typing.type;
      if (path === undefined) return undefined;
      found = resolvePath(found.site, path, typing.like === undefined ? 'type' : 'data');
    }
    return undefined;
  });
}

function externalStep(
  typing: Typing,
): { path: string; kind: Kind; external?: boolean | undefined } | undefined {
  if (typing.ref !== undefined || typing.components) return undefined;
  if (typing.like !== undefined) return { path: typing.like, kind: 'data' };
  if (typing.type !== undefined)
    return { path: typing.type, kind: 'type', external: typing.externalType };
  return undefined;
}

/** Looks up a type path without falling back to unrelated `DATA` variables for bare type names. */
function resolveStrictType(site: Place, path: string): Found | undefined {
  return SELECTOR_PATTERN.test(path)
    ? resolvePath(site, path, 'type')
    : lookupIn(site, path, 'type', 'type');
}

function nextExternalFound(site: Place, path: string, kind: Kind): Found | undefined {
  return kind === 'type' ? resolveStrictType(site, path) : resolvePath(site, path, 'data');
}

function followExternalType(startFound: Found | undefined): string | undefined {
  let found = startFound;
  const visited = new Set<number>();
  for (let i = 0; found?.typing && i < MAX_DEPTH; i++) {
    if (found.at !== undefined) visited.add(found.at);
    const next = externalStep(found.typing);
    if (!next) return undefined;
    if (next.external) return next.path;
    const resolved = nextExternalFound(found.site, next.path, next.kind);
    if (!resolved || (resolved.at !== undefined && visited.has(resolved.at))) return next.path;
    found = resolved;
  }
  return undefined;
}

/** External target type of a dereferenced data reference (`lr->*-` or `lr->` where `lr TYPE REF TO mara`). */
function dereferencedExternalType(place: Place, beforeRef: readonly string[]): string | undefined {
  const resolved = resolve(resolvePath(place, beforeRef, 'data'));
  const ref = resolved?.typing.ref;
  if (!resolved || ref === undefined || classOf(resolved, resolved.site) !== undefined)
    return undefined;
  const target = resolved.typing.refData
    ? resolvePath(resolved.site, ref, 'data')
    : resolveStrictType(resolved.site, ref);
  if (target) return followExternalType(target);
  return resolved.typing.refData ? undefined : ref;
}

function externalStart(place: Place, parts: readonly string[], kind: Kind): Found | undefined {
  return kind === 'type' && parts.length === 2
    ? lookupIn(place, parts[0] ?? '', 'type', 'type')
    : resolvePath(place, parts, kind);
}

/**
 * The unresolved external type name at the end of a chain (`ls-` where `DATA ls TYPE mara` ->
 * `'mara'`, `lr->` / `lr->*-` where `DATA lr TYPE REF TO mara` -> `'mara'`), or undefined if
 * resolved inside the document or untyped.
 */
export function terminalTypeName(
  place: Place,
  path: readonly string[],
  kind: Kind = 'data',
): string | undefined {
  const parts = path.map((part) => part.toLowerCase());
  return nested(() => {
    if (kind === 'data' && parts.length >= 4 && parts.at(-2) === '*' && parts.at(-3) === '->')
      return dereferencedExternalType(place, parts.slice(0, -2));
    if (kind === 'data' && parts.length >= 2 && parts.at(-1) === '->')
      return dereferencedExternalType(place, parts);
    return followExternalType(externalStart(place, parts, kind));
  });
}

const MAX_COMPONENT_LABELS = 4096;

/** Groups a structure's includes by the component index where each was declared. */
function indexIncludes(includes: readonly Include[]): Map<number, Include[]> {
  const byIndex = new Map<number, Include[]>();
  for (const inc of includes) {
    let list = byIndex.get(inc.index);
    if (!list) byIndex.set(inc.index, (list = []));
    list.push(inc);
  }
  return byIndex;
}

interface LabelMemo {
  complete?: string[];
  byDepth?: Map<number, string[]>;
}

/** Appends unique component labels from `includes` at one index into `out`, up to the cap. */
function appendIncludeLabels(
  found: Resolved,
  includes: readonly Include[],
  push: (label: string) => void,
  out: string[],
): void {
  for (const { typing, suffix } of includes) {
    if (out.length >= MAX_COMPONENT_LABELS) return;
    const included = nested(() => resolve({ ...found, typing, at: undefined }));
    const labels = included ? componentLabels(included) : [];
    for (const label of labels) {
      push(label + suffix);
      if (out.length >= MAX_COMPONENT_LABELS) return;
    }
  }
}

/** Collects a structure's own and included component labels into `out`. */
function collectLabels(found: Resolved, push: (label: string) => void, out: string[]): void {
  const own = [...(found.typing.components?.values() ?? [])].map((c) => c.label ?? '');
  const byIndex = indexIncludes(found.typing.includes ?? []);
  for (let i = 0; i <= own.length; i++) {
    const list = byIndex.get(i);
    if (list) appendIncludeLabels(found, list, push, out);
    if (i < own.length) push(own[i]!);
  }
}

function storeLabelMemo(memo: Map<Typing, LabelMemo>, typing: Typing, out: string[], hits: number) {
  let entry = memo.get(typing);
  if (!entry) memo.set(typing, (entry = {}));
  if (depthLimitHits === hits) {
    entry.complete = out;
  } else {
    (entry.byDepth ??= new Map()).set(depth, out);
  }
}

/** The labels of a structure's components, those INCLUDE takes over in its place. */
function componentLabels(found: Resolved): string[] {
  return (
    nested(() => {
      const { activeLabels: active, labelMemo: memo } = traversalOf();
      const cached = memo.get(found.typing);
      if (cached?.complete) return cached.complete;
      const byDepth = cached?.byDepth?.get(depth);
      if (byDepth) {
        depthLimitHits++;
        return byDepth;
      }
      if (active.has(found.typing)) return [];
      active.add(found.typing);
      const out: string[] = [];
      const seen = new Set<string>();
      const push = (label: string) => {
        if (out.length >= MAX_COMPONENT_LABELS) return;
        const key = label.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        out.push(label);
      };
      const hits = depthLimitHits;
      try {
        collectLabels(found, push, out);
      } finally {
        active.delete(found.typing);
      }
      storeLabelMemo(memo, found.typing, out, hits);
      return out;
    }) ?? []
  );
}

interface ViewerInfo {
  list: ClassInfo[];
  set: Set<ClassInfo>;
  names?: Set<string>;
  friends?: Map<ClassInfo, boolean>;
}

// The class around a place with those it inherits from, per place: completion asks per member.
const viewers = new WeakMap<Place, ViewerInfo>();

/** Appends unvisited direct interfaces of `chain` onto `queue` and `names`. */
function queueViewerInterfaces(
  place: Place,
  chain: ClassInfo[],
  names: Set<string>,
  queue: string[],
): void {
  for (const info of chain) {
    for (const entry of classScope(place, info).interfaces) {
      if (names.has(entry.name)) continue;
      names.add(entry.name);
      queue.push(entry.name);
    }
  }
}

/** Lower-cased class and transitive interface names of the viewer and its ancestors. */
function viewerNames(place: Place, viewer: ViewerInfo): Set<string> {
  if (viewer.names) return viewer.names;
  const names = new Set<string>();
  const queue: string[] = [];
  for (const info of viewer.list) names.add(info.label.toLowerCase());
  queueViewerInterfaces(place, viewer.list, names, queue);
  for (let i = 0; i < queue.length; i++) {
    queueViewerInterfaces(place, lineage(place, queue[i]!), names, queue);
  }
  viewer.names = names;
  return names;
}

/** Whether a class or one it inherits from names one of `info.friends`, cached per `(viewer, info)`. */
function befriended(place: Place, viewer: ViewerInfo, info: ClassInfo): boolean {
  if (!info.friends.length) return false;
  let cache = viewer.friends;
  if (!cache) viewer.friends = cache = new Map();
  const cached = cache.get(info);
  if (cached !== undefined) return cached;
  const names = viewerNames(place, viewer);
  const hit = info.friends.some((friend) => names.has(friend));
  cache.set(info, hit);
  return hit;
}

/**
 * Whether code at the place sees a member `info` declares: a public one anywhere, a protected one
 * in the class and its subclasses, a private one in the class; any in friends and their subclasses.
 */
function visible(place: Place, info: ClassInfo, member: Pick<Member, 'visibility'>): boolean {
  if (member.visibility === 'public') return true;
  let viewer = viewers.get(place);
  if (!viewer) {
    const list = lineage(place, ownerKey(place));
    viewers.set(place, (viewer = { list, set: new Set(list) }));
  }
  if (viewer.list[0] === info || (member.visibility === 'protected' && viewer.set.has(info)))
    return true;
  return befriended(place, viewer, info);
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
  const from = info.from + visibleFrom(classScope(place, info), member.at);
  return place.pos === undefined || from < place.pos;
}

// Whether the method around a place is static, per place: completion asks per member.
const staticMethods = new WeakMap<Place, boolean>();

/** Whether the method around the place is declared with CLASS-METHODS. */
export function inStaticMethod(place: Place): boolean {
  let found = staticMethods.get(place);
  if (found === undefined)
    staticMethods.set(place, (found = methodMember(place)?.isStatic === true));
  return found;
}

/** The member that declares the method around the place (`METHOD zif~m`: the interface's `m`). */
function methodMember(place: Place): Member | undefined {
  const name = methodName(place);
  for (const info of name ? lineage(place, name[0]) : []) {
    const member = memberNamed(place, info, name?.[1] ?? '');
    if (member) return member;
  }
  return undefined;
}

/** A class or interface's members after resolving aliases, as a list and indexed by lower-cased name. */
interface ResolvedMembers {
  list: Member[];
  byName: Map<string, Member>;
}

interface ResolvedMembersMemo {
  complete?: ResolvedMembers;
  byDepth?: Map<number, ResolvedMembers>;
}

const resolvedMembersCache = new WeakMap<Scope, Map<number, ResolvedMembersMemo>>();

/** The member `key` (lower case) a class or interface declares, see declaredMembers. */
const memberNamed = (place: Place, info: ClassInfo, key: string): Member | undefined =>
  resolvedMembers(place, info).byName.get(key);

/** The member an alias stands for (`lif~m` of `ALIASES a FOR lif~m`), if the document has it. */
function aliased(place: Place, alias: string): Member | undefined {
  const parts = alias.split('~');
  const name = parts.pop();
  const owner = parts.pop();
  if (name === undefined) return undefined;
  return nested(() => {
    for (const info of lineage(place, owner)) {
      const found = memberNamed(place, info, name);
      if (found) return found;
    }
    return undefined;
  });
}

const resolvingMembers = new Set<number>();

/** Applies a class's alias target metadata to `member`, if `member` is an alias. */
function resolveMemberAlias(place: Place, scope: Scope, member: Member, key: string): Member {
  const alias = scope.aliases.get(key);
  const target = alias === undefined ? undefined : aliased(place, alias);
  if (!target) return member;
  return {
    ...member,
    option: { ...member.option, type: target.option.type ?? 'method' },
    isStatic: target.isStatic,
  };
}

function storeResolvedMembers(
  byClass: Map<number, ResolvedMembersMemo>,
  from: number,
  entry: ResolvedMembers,
  hits: number,
): void {
  let memo = byClass.get(from);
  if (!memo) byClass.set(from, (memo = {}));
  if (depthLimitHits === hits) {
    memo.complete = entry;
  } else {
    (memo.byDepth ??= new Map()).set(depth, entry);
  }
}

function lookupResolvedMembers(memo: ResolvedMembersMemo | undefined): ResolvedMembers | undefined {
  if (memo?.complete) return memo.complete;
  const byDepth = memo?.byDepth?.get(depth);
  if (byDepth) depthLimitHits++;
  return byDepth;
}

/** Resolves aliases on a class's members once per `(place.global, info.from)`. */
function resolvedMembers(place: Place, info: ClassInfo): ResolvedMembers {
  const scope = classScope(place, info);
  if (!scope.aliases.size || resolvingMembers.has(info.from))
    return { list: scope.members, byName: scope.membersByName };
  let byClass = resolvedMembersCache.get(place.global);
  if (!byClass) resolvedMembersCache.set(place.global, (byClass = new Map()));
  const cached = lookupResolvedMembers(byClass.get(info.from));
  if (cached) return cached;
  resolvingMembers.add(info.from);
  const byName = new Map<string, Member>();
  const list: Member[] = [];
  const hits = depthLimitHits;
  const budgets = budgetLimitHits;
  try {
    for (const member of scope.members) {
      const key = member.option.label.toLowerCase();
      const resolved = resolveMemberAlias(place, scope, member, key);
      if (!byName.has(key)) byName.set(key, resolved);
      list.push(resolved);
    }
  } finally {
    resolvingMembers.delete(info.from);
  }
  const entry = { list, byName };
  if (budgetLimitHits === budgets) storeResolvedMembers(byClass, info.from, entry, hits);
  return entry;
}

/**
 * The members a class or interface declares, an alias with the kind of what it stands for (a
 * static method, an attribute, a constant) and its own name and section.
 */
export function declaredMembers(place: Place, info: ClassInfo): Member[] {
  return resolvedMembers(place, info).list;
}

/** A request for the members of a class or interface: see classMembers. */
interface Expansion {
  place: Place;
  /** Only static members: after `=>`. */
  statics: boolean;
}

/** Prefixes an interface member with `prefix~` unless it already carries a component interface. */
const prefixMember = (option: Completion, prefix: string): Completion =>
  option.label.includes('~') ? option : { ...option, label: `${prefix}~${option.label}` };

/** Direct visible interfaces of every class in `chain`. */
function visibleInterfaces(place: Place, chain: ClassInfo[]): string[] {
  const names: string[] = [];
  for (const info of chain) {
    for (const entry of classScope(place, info).interfaces) {
      if (visible(place, info, entry)) names.push(entry.name);
    }
  }
  return names;
}

/** Appends visible members of `chain` into `add`, optionally prefixed with an interface name. */
function collectChainMembers(
  request: Expansion,
  chain: ClassInfo[],
  prefix: string | undefined,
  add: (option: Completion) => void,
): void {
  const { place, statics } = request;
  for (const info of chain) {
    for (const member of declaredMembers(place, info)) {
      if ((member.isStatic || !statics) && visible(place, info, member)) {
        add(prefix === undefined ? member.option : prefixMember(member.option, prefix));
      }
    }
  }
}

/** Queues unvisited visible interfaces of `chain` onto `queue`. */
function enqueueInterfaces(
  place: Place,
  chain: ClassInfo[],
  visited: Set<string>,
  queue: string[],
): void {
  for (const name of visibleInterfaces(place, chain)) {
    if (visited.has(name)) continue;
    visited.add(name);
    queue.push(name);
  }
}

/**
 * The members of a class or interface the place sees (and those it inherits; implemented
 * interfaces' as `zif~name`), only static ones for `=>`. Null if the document does not define it.
 * Visits each class and composed interface once in O(N) time and memory without recursion.
 */
function classMembers(request: Expansion, root: string): Completion[] | null {
  const { place } = request;
  const rootChain = lineage(place, root);
  if (!rootChain.length) return null;
  const out: Completion[] = [];
  const seen = new Set<string>();
  const add = (option: Completion) => {
    const key = option.label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(option);
  };
  const visited = new Set<string>([root]);
  const queue: string[] = [];
  collectChainMembers(request, rootChain, undefined, add);
  enqueueInterfaces(place, rootChain, visited, queue);
  for (let i = 0; i < queue.length; i++) {
    const name = queue[i]!;
    const chain = lineage(place, name);
    if (!chain.length) continue;
    const prefix = place.global.classes.get(name)?.label ?? name;
    collectChainMembers(request, chain, prefix, add);
    enqueueInterfaces(place, chain, visited, queue);
  }
  return out;
}

/**
 * Whether a member can follow a selector chain: no selector reaches an event (RAISE EVENT and SET
 * HANDLER name it alone), and a type only in static context (`=>`, `lcl=>lif~`).
 */
const selectable = (option: Completion, statics: boolean): boolean =>
  option.type !== 'event' && (option.type !== 'type' || statics);

/** Whether the last non-`~` selector in `parts` is `=>` (`lcl=>`, `lcl=>lif~`, `lcl=>lif~m`). */
function isStaticSelectorChain(parts: readonly string[]): boolean {
  for (let i = parts.length % 2 === 0 ? parts.length - 1 : parts.length - 2; i >= 1; i -= 2) {
    if (parts[i] !== '~') return parts[i] === '=>';
  }
  return false;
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
  const ref = classOf(left, place);
  let structure: Resolved | undefined = selector === '-' ? left : undefined;
  if (left.typing.ref !== undefined && selector !== '-') {
    if (ref !== undefined) {
      const request = { place, statics: isStaticSelectorChain(parts) };
      const members = classMembers(request, ref);
      return members && members.filter((option) => selectable(option, request.statics));
    }
    if (selector === '->') structure = resolve(dereference(left));
  }
  if (!structure?.typing.components) return null;
  return componentLabels(structure).map((label) => ({ label, type: 'property' }));
}

// Occurrences and declarations of a name, for occurrence highlighting and hover: names are the
// same name where they resolve to the same declaration.

/** A name token's name, lower-cased: `lv` of `@lv`. */
const nameText = (node: SyntaxNode, doc: Text): string =>
  doc.sliceString(nameFrom(node), node.to).toLowerCase();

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

const SQL_CLAUSE_MAP = new Map<string, SqlClause>([
  ['select', 'db'],
  ['fields', 'db'],
  ['from', 'db'],
  ['join', 'db'],
  ['group', 'db'],
  ['order', 'db'],
  ['update', 'db'],
  ['insert', 'db'],
  ['modify', 'db'],
  ['delete', 'db'],
  ['into', 'abap'],
  ['appending', 'abap'],
  ['for', 'abap'],
  ['up', 'abap'],
  ['package', 'abap'],
  ['connection', 'db'],
  ['client', 'abap'],
  ['using', 'abap'],
  ['values', 'abap'],
  ['where', 'cond'],
  ['on', 'cond'],
  ['having', 'cond'],
  ['set', 'cond'],
]);
const DYNAMIC_SQL_PREVS = new Set([
  'select',
  'single',
  'distinct',
  'fields',
  'from',
  'join',
  'where',
  'and',
  'or',
  'not',
  'by',
  'having',
  'set',
  'update',
  'insert',
  'modify',
  'delete',
  'connection',
]);
const SQL_COMPARE_OPS = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);
const SQL_COMPARE_WORDS = new Set([
  'eq',
  'ne',
  'lt',
  'le',
  'gt',
  'ge',
  'in',
  'like',
  'between',
  'is',
]);

type SqlClause = 'db' | 'abap' | 'cond';
interface SqlClauseSpan {
  from: number;
  clause: SqlClause;
}
interface SqlTreeCache {
  hostEscape: Map<number, boolean>;
  clauses: Map<number, readonly SqlClauseSpan[]>;
  sources: Map<number, ReadonlySet<string>>;
  chainBounds: Map<number, { start: SyntaxNode; end: SyntaxNode }>;
}
const sqlTreeCache = new WeakMap<Tree, SqlTreeCache>();

function sqlCacheFor(tree: Tree): SqlTreeCache {
  let cache = sqlTreeCache.get(tree);
  if (!cache) {
    cache = {
      hostEscape: new Map(),
      clauses: new Map(),
      sources: new Map(),
      chainBounds: new Map(),
    };
    sqlTreeCache.set(tree, cache);
  }
  return cache;
}

/** Cached `(start, end)` chain boundaries for `node` inside `tree`, avoiding repeated chain walks. */
function cachedChainBounds(tree: Tree, node: SyntaxNode): { start: SyntaxNode; end: SyntaxNode } {
  const map = sqlCacheFor(tree).chainBounds;
  const cached = map.get(node.from);
  if (cached) return cached;
  const bounds = { start: chainStart(node), end: chainEnd(node) };
  for (
    let cur: SyntaxNode | null = bounds.start;
    cur && cur.from <= bounds.end.from;
    cur = cur.nextSibling
  ) {
    map.set(cur.from, bounds);
  }
  return bounds;
}

const isHostNode = (name: string): boolean =>
  name === 'HostVariable' || name === 'HostExpression' || name === 'HostMarker';

/** Whether `outer` (outermost Open SQL statement) uses `@` host escaping anywhere inside it. */
function hasHostEscape(tree: Tree, outer: SyntaxNode): boolean {
  const map = sqlCacheFor(tree).hostEscape;
  const cached = map.get(outer.from);
  if (cached !== undefined) return cached;
  let found = false;
  const cur = outer.cursor();
  if (cur.firstChild()) {
    do {
      if (isHostNode(cur.name)) {
        found = true;
        break;
      }
    } while (cur.next() && cur.from < outer.to);
  }
  map.set(outer.from, found);
  return found;
}

const DML_FROM_ABAP = new Set(['update', 'insert', 'modify', 'delete']);

const isForDbClause = (c: SyntaxNode, doc: Text): boolean => {
  const next = nextOf(c);
  return isWord(next, 'select', doc) || isWord(next, 'update', doc);
};

const isContextDbClause = (c: SyntaxNode, w: string, doc: Text): boolean =>
  (w === 'into' && isWord(prevOf(c), 'insert', doc)) || (w === 'for' && isForDbClause(c, doc));

function stepSelectClause(
  c: SyntaxNode,
  current: SqlClause,
  fromIsAbap: boolean,
  doc: Text,
): SqlClause {
  if (c.name === 'SELECT') return 'db';
  if (c.name !== 'Keyword') return current;
  const w = lowerText(c, doc);
  if (w === 'fields' && isWord(prevOf(c), 'corresponding', doc)) return current;
  if (w === 'from' && fromIsAbap) return 'abap';
  if (isContextDbClause(c, w, doc)) return 'db';
  return SQL_CLAUSE_MAP.get(w) ?? current;
}

const scopeFirstToken = (scope: SyntaxNode): SyntaxNode | null =>
  (scope.name === 'ParenGroup' ? scope.firstChild?.nextSibling : scope.firstChild) ?? null;

/** Cached clause transition table for an Open SQL scope. */
function clauseSpansOf(tree: Tree, scope: SyntaxNode, doc: Text): readonly SqlClauseSpan[] {
  const map = sqlCacheFor(tree).clauses;
  const cached = map.get(scope.from);
  if (cached) return cached;
  const first = scopeFirstToken(scope);
  const headWord = first?.name === 'Keyword' ? lowerText(first, doc) : '';
  const fromIsAbap = DML_FROM_ABAP.has(headWord) && !isWord(nextOf(first!), 'from', doc);
  let clause: SqlClause = headWord === 'open' ? 'abap' : 'db';
  const spans: SqlClauseSpan[] = [{ from: scope.from, clause }];
  for (let c = first; c; c = c.nextSibling) {
    const next = stepSelectClause(c, clause, fromIsAbap, doc);
    if (next !== clause) spans.push({ from: c.from, clause: (clause = next) });
  }
  map.set(scope.from, spans);
  return spans;
}

/** Active Open SQL clause kind (`db`, `abap`, or `cond`) at `pos` inside a query scope. */
function selectClauseAt(tree: Tree, scope: SyntaxNode, pos: number, doc: Text): SqlClause {
  const spans = clauseSpansOf(tree, scope, doc);
  let lo = 0;
  let hi = spans.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (spans[mid]!.from < pos) lo = mid;
    else hi = mid - 1;
  }
  return spans[lo]!.clause;
}

const DB_DML_ADDITIONS = new Set(['client', 'connection']);
const DB_DML_USING_NEXT = new Set(['client', 'clients', 'all']);

function isDbDmlAddition(after: SyntaxNode, word: string, doc: Text): boolean {
  if (DB_DML_ADDITIONS.has(word)) return true;
  if (word !== 'using') return false;
  const next = nextOf(after);
  return next !== null && DB_DML_USING_NEXT.has(lowerText(next, doc));
}

/** Whether `first` is `INSERT/MODIFY/DELETE <table> [USING CLIENT|CLIENT|CONNECTION] FROM` (database DML). */
function isDbTableDml(tree: Tree, stmt: SyntaxNode, first: SyntaxNode, doc: Text): boolean {
  const target = nextOf(first);
  const after = target ? nextOf(target) : null;
  if (!after || after.name !== 'Keyword') return false;
  const word = lowerText(after, doc);
  if (isDbDmlAddition(after, word, doc)) return true;
  if (word !== 'from') return false;
  return (
    isWord(first, 'insert', doc) || isWord(nextOf(after), 'table', doc) || hasHostEscape(tree, stmt)
  );
}

/** Whether `first` begins a non-SELECT Open SQL statement (`WITH`, `OPEN CURSOR`, `UPDATE`, DB `INSERT`/`MODIFY`/`DELETE`). */
function isOtherSqlHead(tree: Tree, stmt: SyntaxNode, first: SyntaxNode, doc: Text): boolean {
  if (first.name === 'WITH' || isWord(first, 'with', doc) || isWord(first, 'update', doc))
    return true;
  if (isWord(first, 'open', doc)) return isWord(nextOf(first), 'cursor', doc);
  if (isWord(first, 'insert', doc))
    return isWord(nextOf(first), 'into', doc) || isDbTableDml(tree, stmt, first, doc);
  if (isWord(first, 'delete', doc))
    return isWord(nextOf(first), 'from', doc) || isDbTableDml(tree, stmt, first, doc);
  return isWord(first, 'modify', doc) && isDbTableDml(tree, stmt, first, doc);
}

/** Whether `node` starts an Open SQL query or DML scope. */
function isSqlQueryScope(tree: Tree, cur: SyntaxNode, doc: Text): boolean {
  const first = cur.name === 'ParenGroup' ? nextOf(cur.firstChild!) : cur.firstChild;
  if (!first) return false;
  if (first.name === 'SELECT' || isWord(first, 'select', doc)) return true;
  return cur.name !== 'ParenGroup' && isOtherSqlHead(tree, cur, first, doc);
}

interface SqlEnclosing {
  inner: SyntaxNode;
  outer: SyntaxNode;
}

const isStatementNode = (node: SyntaxNode): boolean =>
  node.name === 'Statement' || node.name === 'BlockHeader';

const isSubqueryGroup = (tree: Tree, node: SyntaxNode, doc: Text): boolean =>
  node.name === 'ParenGroup' && isSqlQueryScope(tree, node, doc);

function isHostRooted(tree: Tree, node: SyntaxNode | null): boolean {
  if (!node) return false;
  const root = cachedChainBounds(tree, node).start;
  return root.name === 'HostVariable' || root.name === 'HostExpression';
}

/** Whether `node` is an offset operand attached via `OffsetSelector` (`+`) to a host chain. */
function isHostOffsetRoot(tree: Tree, node: SyntaxNode): boolean {
  const sel = node.prevSibling;
  if (!sel || sel.name !== 'OffsetSelector' || sel.to !== node.from) return false;
  const base = sel.prevSibling;
  return base !== null && base.to === sel.from && isHostRooted(tree, base);
}

/** Whether `group` is a table-index `BracketGroup` rooted in a `@` host variable or `@<fs>`. */
function isHostBracketGroup(tree: Tree, group: SyntaxNode): boolean {
  const prev = group.prevSibling;
  return prev !== null && prev.to === group.from && isHostRooted(tree, prev);
}

/** Whether `group` is a substring length `ParenGroup` attached to a host variable or host offset. */
function isHostLengthGroup(tree: Tree, group: SyntaxNode): boolean {
  const prev = group.prevSibling;
  if (!prev || prev.to !== group.from) return false;
  return isHostRooted(tree, prev) || isHostOffsetRoot(tree, prev);
}

const isHostBoundary = (tree: Tree, node: SyntaxNode): boolean =>
  node.name === 'HostExpression' ||
  (node.name === 'BracketGroup' && isHostBracketGroup(tree, node)) ||
  (node.name === 'ParenGroup' && isHostLengthGroup(tree, node));

/** Innermost Open SQL scope and outermost enclosing SQL statement (outside host expressions/indexes). */
function enclosingSelect(tree: Tree, node: SyntaxNode, doc: Text): SqlEnclosing | null {
  let inner: SyntaxNode | null = null;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (isHostBoundary(tree, cur)) return null;
    if (isStatementNode(cur)) {
      const scope = inner ?? (isSqlQueryScope(tree, cur, doc) ? cur : null);
      return scope ? { inner: scope, outer: cur } : null;
    }
    if (!inner && isSubqueryGroup(tree, cur, doc)) inner = cur;
  }
  return null;
}

const isDynamicClauseKeyword = (node: SyntaxNode | null, doc: Text): boolean =>
  node !== null &&
  (node.name === 'SELECT' ||
    (isWord(node, 'into', doc) && isWord(prevOf(node), 'insert', doc)) ||
    ((node.name === 'Keyword' || node.name === 'OperatorWord') &&
      DYNAMIC_SQL_PREVS.has(lowerText(node, doc))));

/** Whether `head..tail` is tightly parenthesized `(var)` as required for ABAP dynamic Open SQL. */
function isSoleParenChain(head: SyntaxNode, tail: SyntaxNode): boolean {
  const open = prevOf(head);
  const close = nextOf(tail);
  return (
    open?.name === '(' && close?.name === ')' && open.to === head.from && tail.to === close.from
  );
}

function isDynamicPrev(group: SyntaxNode, doc: Text): boolean {
  let cur = group;
  let prev = prevOf(cur);
  while (prev?.name === '(' && cur.parent?.name === 'ParenGroup') {
    cur = cur.parent;
    prev = prevOf(cur);
  }
  return isDynamicClauseKeyword(prev, doc);
}

/** Whether `node` is a dynamic Open SQL `(var)` operand (not `MAX( col )`, `IN ( col )`, or `( qty ) + 1`). */
function isDynamicSqlOperand(head: SyntaxNode, tail: SyntaxNode, doc: Text): boolean {
  const group = head.parent;
  if (group?.name !== 'ParenGroup' || group.prevSibling?.to === group.from) return false;
  if (!isSoleParenChain(head, tail) || !isDynamicPrev(group, doc)) return false;
  const after = nextOf(group);
  return after?.name !== 'Operator' && !isSqlCompareNext(after, doc);
}

/** Whether `next` is an SQL comparison operator/keyword marking `node` as a predicate LHS column. */
function isSqlCompareNext(next: SyntaxNode | null, doc: Text): boolean {
  const isNot =
    next !== null &&
    (next.name === 'OperatorWord' || next.name === 'Keyword') &&
    lowerText(next, doc) === 'not';
  const token = isNot ? nextOf(next) : next;
  if (!token) return false;
  if (token.name === 'Operator') return SQL_COMPARE_OPS.has(doc.sliceString(token.from, token.to));
  return (
    (token.name === 'OperatorWord' || token.name === 'Keyword') &&
    SQL_COMPARE_WORDS.has(lowerText(token, doc))
  );
}

function recordAliasAfter(anchor: SyntaxNode, names: Set<string>, doc: Text): boolean {
  const asKw = nextOf(anchor);
  const alias = isWord(asKw, 'as', doc) ? nextOf(asKw!) : null;
  if (!alias) return false;
  names.add(lowerText(alias, doc));
  return true;
}

function pushJoinSourceGroup(
  group: SyntaxNode,
  stack: SyntaxNode[],
  names: Set<string>,
  doc: Text,
): void {
  const first = group.firstChild ? nextOf(group.firstChild) : null;
  if (!first || first.name === 'SELECT' || isWord(first, 'select', doc)) return;
  const joins: SyntaxNode[] = [];
  for (let c = first.nextSibling; c; c = c.nextSibling) {
    if (!isWord(c, 'join', doc)) continue;
    const next = nextOf(c);
    if (next) joins.push(next);
  }
  if (joins.length === 0 && first.name !== 'ParenGroup') {
    recordAliasAfter(group, names, doc);
    return;
  }
  stack.push(first, ...joins);
}

function hostSourceEnd(cur: SyntaxNode): SyntaxNode {
  const end = chainEnd(cur);
  const next = end.nextSibling;
  return next?.name === 'BracketGroup' && end.to === next.from ? next : end;
}

function sourceAnchor(cur: SyntaxNode, doc: Text): SyntaxNode | null {
  if (cur.name === 'HostVariable' || cur.name === 'HostExpression') return hostSourceEnd(cur);
  if (cur.name === 'Operator' && doc.sliceString(cur.from, cur.to) === '+') return nextOf(cur);
  const after = nextOf(cur);
  return after?.name === 'ParenGroup' && cur.to === after.from ? after : cur;
}

function recordSqlSourceName(cur: SyntaxNode, names: Set<string>, doc: Text): void {
  const anchor = sourceAnchor(cur, doc);
  if (!anchor || recordAliasAfter(anchor, names, doc)) return;
  if (NAME_TOKENS.has(cur.name)) names.add(lowerText(cur, doc));
}

function collectSqlSourceNames(node: SyntaxNode | null, names: Set<string>, doc: Text): void {
  if (!node) return;
  const stack: SyntaxNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.name === 'ParenGroup') pushJoinSourceGroup(cur, stack, names, doc);
    else recordSqlSourceName(cur, names, doc);
  }
}

/** Cached table/alias qualifier names declared in `FROM`/`JOIN` of `scope`. */
function sqlSourceNames(tree: Tree, scope: SyntaxNode, doc: Text): ReadonlySet<string> {
  const map = sqlCacheFor(tree).sources;
  const cached = map.get(scope.from);
  if (cached) return cached;
  const names = new Set<string>();
  for (let c = scopeFirstToken(scope); c; c = c.nextSibling) {
    if (c.name === 'Keyword' && (isWord(c, 'from', doc) || isWord(c, 'join', doc))) {
      collectSqlSourceNames(nextOf(c), names, doc);
    }
  }
  map.set(scope.from, names);
  return names;
}

function isVisibleSqlQualifier(
  tree: Tree,
  scope: SqlEnclosing,
  head: SyntaxNode,
  doc: Text,
): boolean {
  const name = lowerText(head, doc);
  for (let cur: SyntaxNode | null = scope.inner; cur; cur = cur.parent) {
    if (cur === scope.inner || isSubqueryGroup(tree, cur, doc) || cur === scope.outer) {
      if (sqlSourceNames(tree, cur, doc).has(name)) return true;
    }
    if (cur === scope.outer) break;
  }
  return false;
}

const isSqlCondColumn = (
  tree: Tree,
  scope: SqlEnclosing,
  bounds: { start: SyntaxNode; end: SyntaxNode },
  doc: Text,
): boolean =>
  isSqlCompareNext(nextOf(bounds.end), doc) ||
  (bounds.start.nextSibling?.name === 'InterfaceSelector' &&
    bounds.start.nextSibling.nextSibling?.from === bounds.end.from &&
    isVisibleSqlQualifier(tree, scope, bounds.start, doc));

function activeSqlClause(tree: Tree, scope: SyntaxNode, node: SyntaxNode, doc: Text): SqlClause {
  const outer = selectClauseAt(tree, scope, node.from, doc);
  if (outer !== 'db') return outer;
  const groups: SyntaxNode[] = [];
  for (let cur = node.parent; cur && cur !== scope; cur = cur.parent) {
    if (cur.name === 'ParenGroup') groups.push(cur);
  }
  for (let i = groups.length - 1; i >= 0; i--) {
    const innerClause = selectClauseAt(tree, groups[i]!, node.from, doc);
    if (innerClause !== 'db') return innerClause;
  }
  return 'db';
}

const isHostChainStart = (tree: Tree, head: SyntaxNode): boolean =>
  head.name === 'HostVariable' || head.name === 'HostExpression' || isHostOffsetRoot(tree, head);

/** Whether `node` is an unescaped Open SQL column, table, or alias rather than an ABAP name. */
function isOpenSqlName(tree: Tree, node: SyntaxNode, doc: Text): boolean {
  if (node.parent?.name === 'InlineDeclaration') return false;
  const scope = enclosingSelect(tree, node, doc);
  if (!scope) return false;
  const bounds = cachedChainBounds(tree, node);
  if (isHostChainStart(tree, bounds.start)) return false;
  if (isDynamicSqlOperand(bounds.start, bounds.end, doc)) return false;
  const clause = activeSqlClause(tree, scope.inner, node, doc);
  if (clause === 'db') return true;
  if (clause !== 'cond') return false;
  return hasHostEscape(tree, scope.outer) || isSqlCondColumn(tree, scope, bounds, doc);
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

/** The procedure around `pos`, if any. */
function procedureAt(tree: Tree, pos: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    if (PROCEDURES.has(node.name) && node.from < pos && pos <= node.to) return node;
  }
  return null;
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
  return chainOf(first, node, doc).toLowerCase().split(SELECTOR_PATTERN);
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

/** Whether `node` is a condition keyword/operator word (`WHERE`, `UNTIL`, `AND`, `OR`, `NOT`, ...). */
const isConditionWord = (node: SyntaxNode | null, doc: Text): boolean =>
  node !== null &&
  (node.name === 'Keyword' || node.name === 'OperatorWord') &&
  CONDITION_BEFORE_GROUP.has(lowerText(node, doc));

const isEqualsAfter = (node: SyntaxNode, doc: Text): boolean => {
  const operator = nextOf(node);
  return operator?.name === 'Operator' && lowerText(operator, doc) === '=';
};

/** The call whose formal parameter (or component) `node` names, before its `=`. */
function callOf(
  node: SyntaxNode,
  doc: Text,
  isExprBinder: (target: SyntaxNode) => boolean,
  bounds: ChainBounds,
): Call | null {
  const { start: first, end } = bounds;
  if (!isEqualsAfter(end, doc)) return null;
  if (isExprBinder(first) || isConditionWord(prevOf(first), doc)) return null;
  const call = node.parent?.name === 'Statement' ? statementCall(node, doc) : groupCall(node, doc);
  if (!call) return null;
  // Only component constructors (VALUE, CORRESPONDING) take component chains (`sub-comp = 1`).
  return first.from < end.from && !COMPONENT_OPERATORS.has(call.operator) ? null : call;
}

/** Condition keywords before a grouped condition `( a = 1 )` that is not a VALUE tuple. */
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

/** The callee name of a `ParenGroup`, or of an enclosing `ParenGroup` for table rows `VALUE tt( ( ... ) )`. */
function groupCallee(group: SyntaxNode, doc: Text): { name: SyntaxNode; nested: boolean } | null {
  const direct = calleeOf(group);
  if (direct) return { name: direct, nested: false };
  // Only a bare tuple `(` (not `COND #( ... )`, `xsdbool( ... )`, or `WHERE ( ... )`) inherits its
  // enclosing component constructor.
  if (group.prevSibling && group.prevSibling.to === group.from) return null;
  if (isConditionWord(prevOf(group), doc)) return null;
  const outer = group.parent?.name === 'ParenGroup' ? calleeOf(group.parent) : null;
  return outer ? { name: outer, nested: true } : null;
}

const isAllowedCallKeyword = (keyword: string, isNested: boolean) => {
  const isComponent = COMPONENT_OPERATORS.has(keyword);
  if (isNested) return isComponent;
  return !keyword || keyword === 'new' || isComponent;
};

/** The call whose parentheses hold `node`: `m( p = 1 )`, `NEW c( p = 1 )`, `VALUE tt( ( c = 1 ) )`. */
function groupCall(node: SyntaxNode, doc: Text): Call | null {
  const group = node.parent;
  const hit = group?.name === 'ParenGroup' ? groupCallee(group, doc) : null;
  const callee = hit && chainAt(hit.name, doc);
  if (!hit || !callee) return null;
  const keyword = constructorOf(chainStart(hit.name), callee, doc);
  if (!isAllowedCallKeyword(keyword, hit.nested)) return null;
  return { callee, operator: keyword === 'new' || COMPONENT_OPERATORS.has(keyword) ? keyword : '' };
}

/** The name `group` follows without space: `m` of `m( ... )`. */
function calleeOf(group: SyntaxNode): SyntaxNode | null {
  const name = group.prevSibling;
  return name?.name === 'Identifier' && name.to === group.from ? name : null;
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
  return creation(target, words === 'create object', doc);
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

/** The constructor call of `CREATE OBJECT target` (`object`) or `RAISE EXCEPTION`, from TYPE. */
function creation(target: SyntaxNode, object: boolean, doc: Text): Call | null {
  const type = typeAfter(target, doc);
  if (type !== undefined) return type && callAt(type, 'new', doc);
  return object ? callAt(target, 'object', doc) : null;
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

/** Resolves a component chain (`sub-comp`) starting from a constructed type (`callee`). */
function componentChain(
  place: Place,
  callee: readonly string[],
  parts: readonly string[],
): Found | undefined {
  return nested(() => {
    let found: Found | undefined = resolve(resolvePath(place, callee, 'type'));
    for (let i = 0; found && i < parts.length; i += 2) {
      if (i > 0 && parts[i - 1] !== '-') return undefined;
      const resolved: Resolved | undefined = i === 0 ? (found as Resolved) : resolve(found);
      found = resolved && component(resolved, parts[i] ?? '');
    }
    return found;
  });
}

/** What a formal parameter or component chain `parts` of a call resolves to. */
function argument(place: Place, call: Call, parts: readonly string[]): Found | undefined {
  const { callee, operator } = call;
  if (COMPONENT_OPERATORS.has(operator)) return componentChain(place, callee, parts);
  const key = parts[0] ?? '';
  let ref: string | undefined;
  if (operator === 'new') ref = callee.join('');
  else if (operator === 'object') ref = resolve(resolvePath(place, callee, 'data'))?.typing.ref;
  else ref = methodOwner(place, callee);
  const method = operator ? 'constructor' : (callee.at(-1) ?? '');
  const found = ref === undefined ? null : methodIn(place, ref, method);
  return found ? parameterIn(place, found, key) : undefined;
}

/**
 * The class or interface whose method a call's chain names, if code at the place may call it
 * (a private method's parameters are no names outside its class): `lo` in `lo->m`, the own
 * for `m`.
 */
function methodOwner(place: Place, callee: string[]): string | undefined {
  if (!resolvePath(place, [...callee.slice(0, -1), `${callee.at(-1)}${CALL}`], 'data'))
    return undefined;
  if (callee.length === 1) return ownerKey(place);
  return resolve(resolvePath(place, callee.slice(0, -1), 'data'))?.typing.ref;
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
 * is looked up as. The constructor type of `VALUE lcl=>ty( )` is a type, and no call.
 */
interface Reference {
  chain: string[];
  after: string;
  kind: Kind;
  constructorOp: string;
}

/** The reference the name `node` makes, see Reference; null after a table expression. */
function referenceAt(node: SyntaxNode, doc: Text): Reference | null {
  const chain = chainAt(node, doc);
  if (!chain) return null;
  const first = chainStart(node);
  const constructorOp = constructorOf(first, chain, doc);
  const kind = constructorOp ? constructedKind(node) : kindAt(first, doc);
  // `run( )` names the method where a variable `run` is seen.
  if (kind === 'data' && callsMethod(node, doc)) chain.push(`${chain.pop()}${CALL}`);
  return { chain, after: selectorAfter(node, doc), kind, constructorOp };
}

/**
 * The constructor operator (lower case) a chain names the type of (`VALUE lcl=>ty( )`), '' if
 * none: one through a call (`NEW lcl( )->m( )`) names what the call gives.
 */
function constructorOf(first: SyntaxNode, chain: string[], doc: Text): string {
  const word = prevOf(first);
  if (word?.name !== 'Keyword' || chain.some((part) => part.endsWith(CALL))) return '';
  const keyword = lowerText(word, doc);
  return CONSTRUCTORS.has(keyword) ? keyword : '';
}

/** A constructor's operand: its type before its parentheses (`VALUE t( )`), data else (`VALUE c`). */
const constructedKind = (node: SyntaxNode): Kind => (calls(node) ? 'type' : 'data');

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
 * stands (`classAt`) a class, a name after `TYPE` (`TYPE REF TO`, `TYPE TABLE OF`) a type,
 * others data. A constructor's operand: see constructorOf.
 */
function kindAt(node: SyntaxNode, doc: Text): Kind {
  const prev = prevOf(node);
  const header = headerKind(node, prev);
  if (header) return header;
  const kw = keywordBefore(prev);
  const kind = kw?.name === 'Keyword' ? KIND_AFTER.get(lowerText(kw, doc)) : undefined;
  if (kind) return kind;
  if (classAt(node, doc)) return 'class';
  return prev && typedAfter(prev, doc) ? 'type' : 'data';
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
function callsMethod(node: SyntaxNode, doc: Text, bounds?: ChainBounds): boolean {
  if (calls(node)) return /^\(\s|^\(\)/u.test(doc.sliceString(node.to, node.to + 2));
  const atEnd = bounds ? bounds.end.from === node.from : chainEnd(node).from === node.from;
  const head = atEnd ? headOf(node.parent, doc) : null;
  const firstFrom = bounds ? bounds.start.from : chainStart(node).from;
  return head?.[0] === 'call method' && targetOf(node, head[1]).from === firstFrom;
}

/** Whether a call's parentheses follow the name: `t( ` of `VALUE t( )`, not `VALUE c`. */
function calls(node: SyntaxNode): boolean {
  const group = node.nextSibling;
  return group?.name === 'ParenGroup' && group.from === node.to;
}

/** Whether the keywords that end at `last` name a type: `TYPE`, `TYPE STANDARD TABLE OF`. */
function typedAfter(last: SyntaxNode, doc: Text): boolean {
  for (let n: SyntaxNode | null = last; n?.name === 'Keyword'; n = prevOf(n)) {
    const word = lowerText(n, doc);
    if (word === 'type' || word === 'like') return word === 'type';
  }
  return false;
}

/** What a name stands for: its declaration's start, or a key that undeclared names share. */
type Identity = number | string;

/** The innermost procedure or definition around a name (else its top-level node), with its names. */
interface Home {
  node: SyntaxNode;
  scope: Scope;
}

const isBinderNode = (node: SyntaxNode | null): node is SyntaxNode =>
  node !== null && (node.name === 'Identifier' || node.name === 'FieldSymbol');

const isLetBinding = (child: SyntaxNode, doc: Text): boolean => {
  if (!isBinderNode(child)) return false;
  const op = nextOf(child);
  return op?.name === 'Operator' && lowerText(op, doc) === '=';
};

interface BinderSource {
  typing: Typing;
  resolveAt: number;
}

interface BinderEntry {
  at: number;
  visibleFrom: number;
  label: string;
  source?: BinderSource | undefined;
  /** Row source retained on a `FOR GROUPS g OF wa IN src` binder for `FOR m IN GROUP g`. */
  groupRow?: BinderSource | undefined;
}

interface GroupBinders {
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

function recordBinder(
  candidate: SyntaxNode | null,
  fromPos: number,
  scan: BinderIndexScan,
  extra?: { source?: BinderSource | undefined; groupRow?: BinderSource | undefined },
): void {
  if (!isBinderNode(candidate)) return;
  scan.binders.declarations.add(candidate.from);
  const label = scan.doc.sliceString(nameFrom(candidate), candidate.to);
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

/** Binary-searches the latest binder for `key` visible at `pos` inside `binders`, or null. */
function lookupGroupBinder(binders: GroupBinders, key: string, pos: number): BinderEntry | null {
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

const bindersByTree = new WeakMap<Tree, Map<number, GroupBinders>>();

/** Cached binder index for `group` in `tree`, shared across typing, completion, and occurrences. */
function cachedGroupBinders(tree: Tree, group: SyntaxNode, doc: Text): GroupBinders {
  let byGroup = bindersByTree.get(tree);
  if (!byGroup) bindersByTree.set(tree, (byGroup = new Map()));
  let binders = byGroup.get(group.from);
  if (!binders) byGroup.set(group.from, (binders = indexGroupBinders(tree, group, doc)));
  return binders;
}

/** Innermost enclosing `FOR`/`LET` binder for `key` visible at `pos`, or null. */
function findExpressionBinder(tree: Tree, pos: number, key: string, doc: Text): BinderEntry | null {
  for (let group: SyntaxNode | null = tree.resolveInner(pos, -1); group; group = group.parent) {
    if (group.name !== 'ParenGroup') continue;
    const hit = lookupGroupBinder(cachedGroupBinders(tree, group, doc), key, pos);
    if (hit) return hit;
  }
  return null;
}

/** Whether `key` (lower case) is bound by an enclosing `FOR` or `LET` expression at `pos`. */
export function isExpressionBound(tree: Tree, pos: number, key: string, doc: Text): boolean {
  return findExpressionBinder(tree, pos, key, doc) !== null;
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

/** The adjacent selector after `node` (skipping an attached call `ParenGroup` / table `BracketGroup`s). */
function nextAdjacentSelector(node: SyntaxNode): SyntaxNode | null {
  let cur = node;
  let next = cur.nextSibling;
  if (next?.name === 'ParenGroup' && next.from === cur.to) {
    cur = next;
    next = cur.nextSibling;
  }
  while (isTableIndex(next) && next.from === cur.to) {
    cur = next;
    next = cur.nextSibling;
  }
  return next && next.from === cur.to && SELECTORS.has(next.name) ? next : null;
}

interface ChainLinkState {
  found: Found | undefined;
  identity: Identity;
  staticOnly: boolean;
  boundKey: string | null;
  kind: Kind;
  constructorOp: string;
}

interface ChainBounds {
  start: SyntaxNode;
  end: SyntaxNode;
}

/** Resolves the names of a document, remembering what a scope's names resolve to. */
class Resolver {
  private readonly tree: Tree;
  private readonly doc: Text;
  private readonly memo = new Map<string, Identity>();
  private readonly homes = new Map<number, Home>();
  private readonly chainLinks = new Map<number, ChainLinkState>();
  private readonly chainBounds = new Map<number, ChainBounds>();

  constructor(state: EditorState) {
    this.tree = syntaxTree(state);
    this.doc = state.doc;
  }

  /**
   * What the name `node` stands for: the start of its declaration (its own, on a declaration), or
   * for a name the document does not declare a key it shares with the names that resolve alike.
   */
  identity(node: SyntaxNode): Identity {
    // `END OF s` / `END OF ENUM s` names the structure or enum it closes.
    const opening = openingName(node, this.doc);
    if (opening) return this.identity(opening);
    const home = this.home(node);
    if (home.scope.declaring.has(node.from - home.node.from) || this.isExpressionBinder(node))
      return node.from;
    const call = this.callOf(node);
    if (call) return this.callIdentity(home, node, call);
    return this.referenceIdentity(home, node);
  }

  /** Computes and caches `(start, end)` for every name token in `node`'s adjacent selector chain. */
  private boundsOf(node: SyntaxNode): ChainBounds {
    const cached = this.chainBounds.get(node.from);
    if (cached) return cached;
    const first = chainStart(node);
    const end = chainEnd(node);
    const bounds: ChainBounds = { start: first, end };
    for (let cur: SyntaxNode | null = first; cur && cur.from <= end.from; cur = cur.nextSibling) {
      if (NAME_TOKENS.has(cur.name)) this.chainBounds.set(cur.from, bounds);
    }
    return bounds;
  }

  /** The call whose formal parameter or component `node` names, using cached chain bounds and binders. */
  callOf(node: SyntaxNode): Call | null {
    return callOf(node, this.doc, (target) => this.isExpressionBinder(target), this.boundsOf(node));
  }

  private isExpressionBinder(node: SyntaxNode): boolean {
    const group = node.parent;
    return group?.name === 'ParenGroup' && this.bindersOf(group).declarations.has(node.from);
  }

  private bindersOf(group: SyntaxNode): GroupBinders {
    return cachedGroupBinders(this.tree, group, this.doc);
  }

  private expressionBinderEntry(node: SyntaxNode, key: string): BinderEntry | null {
    for (let group = node.parent; group; group = group.parent) {
      if (group.name !== 'ParenGroup') continue;
      const hit = lookupGroupBinder(this.bindersOf(group), key, node.from);
      if (hit) return hit;
    }
    return null;
  }

  private expressionBinder(node: SyntaxNode, key: string): number | null {
    return this.expressionBinderEntry(node, key)?.at ?? null;
  }

  private callRootBinder(node: SyntaxNode, call: Call): BinderEntry | null {
    const root = call.callee[0];
    if (!root || COMPONENT_OPERATORS.has(call.operator) || call.operator === 'new') return null;
    if (call.operator !== 'object' && call.callee[1] !== '->' && call.callee[1] !== '-')
      return null;
    return this.expressionBinderEntry(node, stripRow(root));
  }

  private callIdentity(home: Home, node: SyntaxNode, call: Call): Identity {
    const arg =
      COMPONENT_OPERATORS.has(call.operator) && prevOf(node)?.name === 'StructureSelector'
        ? (chainAt(node, this.doc)?.join('') ?? nameText(node, this.doc))
        : nameText(node, this.doc);
    const binder = this.callRootBinder(node, call);
    if (binder && !binder.source) return `binder:${binder.at}:call:${call.callee.join('')}( ${arg}`;
    const callee = `${call.operator} ${call.callee.join('')}( ${arg}`;
    const binderTag = binder ? `@${binder.at}` : '';
    const scope = `${home.node.from}${this.early(home, call.callee[0] && stripRow(call.callee[0]), node)}${binderTag}`;
    return this.remember(`${scope}:${callee}`, () => this.argument(node, call));
  }

  private linkParts(
    node: SyntaxNode,
    kind: Kind,
    bounds: ChainBounds,
  ): { name: string; after: string } {
    const after = selectorAfter(node, this.doc);
    const name = `${nameText(node, this.doc)}${kind === 'data' && callsMethod(node, this.doc, bounds) ? CALL : ''}`;
    return { name, after };
  }

  private stepBoundLink(
    node: SyntaxNode,
    prevLink: ChainLinkState,
    link: Link,
    constructorOp: string,
  ): ChainLinkState {
    const boundKey = `${prevLink.boundKey}${link.selector}${link.name}`;
    const identity = `${boundKey}${link.after === '=>' || link.after === '~' ? link.after : ''}`;
    const state: ChainLinkState = {
      found: undefined,
      identity,
      staticOnly: false,
      boundKey,
      kind: 'data',
      constructorOp,
    };
    this.chainLinks.set(node.from, state);
    return state;
  }

  private undeclaredMemberKey(prevFound: Found | undefined, selector: string): Identity {
    const left = prevFound ? resolve(prevFound) : undefined;
    return `?${left?.typing.ref ?? left?.at ?? ''}${selector}`;
  }

  /** Wraps `NEW`/`CAST` constructor results as a reference typing for downstream selector links. */
  private wrapConstructorResult(
    constructorOp: string,
    bounds: ChainBounds,
    node: SyntaxNode,
    found: Found | undefined,
  ): Found | undefined {
    if (constructorOp !== 'new' && constructorOp !== 'cast') return found;
    const ref = this.doc.sliceString(bounds.start.from, node.to).toLowerCase();
    return { typing: { ref }, site: placeAt(this.tree, node.to, this.doc), base: 0, at: found?.at };
  }

  private stepResolvedLink(
    node: SyntaxNode,
    prevLink: ChainLinkState,
    link: Link,
    meta: { kind: Kind; nextKind: Kind; constructorOp: string; bounds: ChainBounds },
  ): ChainLinkState {
    const staticOnly = link.selector === '=>' || (link.selector === '~' && prevLink.staticOnly);
    const place = placeAt(this.tree, node.to, this.doc);
    const rawFound = prevLink.found
      ? nested(() => step(place, prevLink.found!, { ...link, staticOnly }, meta.kind))
      : undefined;
    const identity = rawFound?.at ?? this.undeclaredMemberKey(prevLink.found, link.selector);
    const consumedCtor = prevLink.constructorOp !== '' && meta.constructorOp === '';
    const found = consumedCtor
      ? this.wrapConstructorResult(prevLink.constructorOp, meta.bounds, node, rawFound)
      : rawFound;
    const state: ChainLinkState = {
      found,
      identity,
      staticOnly: consumedCtor ? false : staticOnly,
      boundKey: null,
      kind: meta.nextKind,
      constructorOp: meta.constructorOp,
    };
    this.chainLinks.set(node.from, state);
    return state;
  }

  private advanceLink(
    node: SyntaxNode,
    prevLink: ChainLinkState,
    selector: string,
    bounds: ChainBounds,
  ): ChainLinkState {
    const isCall = calls(node);
    const consumedCtor = prevLink.constructorOp !== '' && isCall;
    const kind: Kind = consumedCtor ? 'type' : prevLink.kind;
    const nextKind: Kind = consumedCtor ? 'data' : kind;
    const constructorOp = isCall ? '' : prevLink.constructorOp;
    const { name, after } = this.linkParts(node, kind, bounds);
    const link: Link = { selector, name, after };
    if (kind === 'data' && prevLink.boundKey !== null) {
      return this.stepBoundLink(node, prevLink, link, constructorOp);
    }
    return this.stepResolvedLink(node, prevLink, link, { kind, nextKind, constructorOp, bounds });
  }

  private nextLinkNode(cur: SyntaxNode): { next: SyntaxNode; selector: string } | null {
    const sel = nextAdjacentSelector(cur);
    const next = sel?.nextSibling;
    if (!sel || !next || next.from !== sel.to || !NAME_TOKENS.has(next.name)) return null;
    return { next, selector: lowerText(sel, this.doc) };
  }

  /** Populates `chainLinks` once across the whole chain `bounds.start..bounds.end` in O(N). */
  private resolveChainTo(target: SyntaxNode, bounds: ChainBounds): Identity | undefined {
    const cached = this.chainLinks.get(target.from);
    if (cached) return cached.identity;
    let link = this.chainLinks.get(bounds.start.from);
    if (!link) {
      const ref = referenceAt(bounds.start, this.doc);
      if (!ref) return '?';
      link = this.resolveRootLink(bounds.start, ref, bounds);
    }
    let cur = bounds.start;
    while (cur.from < bounds.end.from) {
      const hop = this.nextLinkNode(cur);
      if (!hop) break;
      link =
        this.chainLinks.get(hop.next.from) ??
        this.advanceLink(hop.next, link, hop.selector, bounds);
      cur = hop.next;
    }
    return this.chainLinks.get(target.from)?.identity;
  }

  private boundRootLink(node: SyntaxNode, reference: Reference): ChainLinkState | null {
    const { chain, after, kind, constructorOp } = reference;
    if (kind !== 'data' || after === '=>' || after === '~') return null;
    const rootName = stripRow(chain[0]!);
    const binder = this.expressionBinderEntry(node, rootName);
    if (!binder) return null;
    const found: Found | undefined = binder.source
      ? {
          typing: binder.source.typing,
          site: placeAt(this.tree, binder.source.resolveAt, this.doc),
          base: 0,
          at: binder.at,
        }
      : undefined;
    const state: ChainLinkState = {
      found,
      identity: binder.at,
      staticOnly: false,
      boundKey: found ? null : `binder:${binder.at}:${rootName}`,
      kind: 'data',
      constructorOp,
    };
    this.chainLinks.set(node.from, state);
    return state;
  }

  private resolveRootLink(
    node: SyntaxNode,
    reference: Reference,
    bounds: ChainBounds,
  ): ChainLinkState {
    const bound = this.boundRootLink(node, reference);
    if (bound) return bound;
    const { chain, after, kind, constructorOp } = reference;
    const place = placeAt(this.tree, node.to, this.doc);
    const rawFound = resolvePath(place, after ? [...chain, after] : chain, kind);
    const consumedCtor = constructorOp !== '' && calls(node);
    const found = consumedCtor
      ? this.wrapConstructorResult(constructorOp, bounds, node, rawFound)
      : rawFound;
    const state: ChainLinkState = {
      found,
      identity: rawFound?.at ?? '?',
      staticOnly: false,
      boundKey: null,
      kind: consumedCtor ? 'data' : kind,
      constructorOp: consumedCtor ? '' : constructorOp,
    };
    this.chainLinks.set(node.from, state);
    return state;
  }

  private referenceIdentity(home: Home, node: SyntaxNode): Identity {
    const bounds = this.boundsOf(node);
    if (bounds.start.from < node.from) {
      const chained = this.resolveChainTo(node, bounds);
      if (chained !== undefined) return chained;
    }
    const cached = this.chainLinks.get(node.from);
    if (cached) return cached.identity;
    const reference = referenceAt(node, this.doc);
    if (!reference) return '?';
    if (reference.chain.length === 1) {
      const { chain, after, kind } = reference;
      if (kind === 'data' && after !== '=>' && after !== '~') {
        const bound = this.expressionBinder(node, chain[0]!);
        if (bound !== null) return this.resolveRootLink(node, reference, bounds).identity;
      }
      const scope = `${home.node.from}${this.early(home, chain[0], node)}`;
      const key = `${scope}:${kind}:${chain[0]}${after}`;
      return this.remember(key, () => this.resolveRootLink(node, reference, bounds).identity);
    }
    return this.resolve(node, reference);
  }

  /**
   * Per namespace, '<' where `node` comes before the procedure or definition `home` declares the
   * name `first` (lower case) in it, which it then does not see yet (localDeclared, sees), else
   * '-': names alike resolve alike where they see the same of home's declarations of the name.
   */
  private early(home: Home, first: string | undefined, node: SyntaxNode): string {
    const { name } = home.node;
    if (first === undefined || (!PROCEDURES.has(name) && !DEFINITIONS.has(name))) return '';
    const marks = NAMESPACES.map((namespace) => {
      const at = home.scope.declared[namespace].get(first);
      return at !== undefined && home.node.from + visibleFrom(home.scope, at) >= node.to
        ? '<'
        : '-';
    });
    return marks.join('');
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
    const parts =
      COMPONENT_OPERATORS.has(call.operator) && prevOf(node)?.name === 'StructureSelector'
        ? chainAt(node, this.doc)
        : null;
    return argument(place, call, parts ?? [nameText(node, this.doc)])?.at ?? '?(';
  }

  /** What a name a chain ends with resolves to, see identity, as the chain's start's `kind`. */
  private resolve(node: SyntaxNode, reference: Reference): Identity {
    const { chain, after, kind } = reference;
    const place = placeAt(this.tree, node.to, this.doc);
    const found = resolvePath(place, after ? [...chain, after] : chain, kind);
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
  private home(node: SyntaxNode): Home {
    let top = node;
    for (let n = node.parent; n?.parent; n = n.parent) {
      if (PROCEDURES.has(n.name) || (DEFINITIONS.has(n.name) && !this.implementation(n))) {
        let home = this.homes.get(n.from);
        if (!home)
          this.homes.set(n.from, (home = { node: n, scope: scopeOf(this.tree, n, this.doc) }));
        return home;
      }
      top = n;
    }
    let home = this.homes.get(top.from);
    if (!home) {
      const scope = top.name === 'LineComment' ? emptyScope() : globalPart(top, this.doc);
      this.homes.set(top.from, (home = { node: top, scope }));
    }
    return home;
  }

  /** Whether a class block is an implementation: it declares no names outside its methods. */
  private implementation(block: SyntaxNode): boolean {
    const name = headerName(block.firstChild);
    return isWord(name && nextOf(name), 'implementation', this.doc);
  }
}

/** A stretch of the document: the editor's visible ranges, say. */
interface Range {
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
      // The ABAP tree, also where abapWithSql mounts SQL trees.
      mode: IterMode.IgnoreMounts,
      enter: (ref) => {
        // A name both ranges touch belongs to the first; the length check spares reading text.
        if (
          NAME_TOKENS.has(ref.name) &&
          ref.from >= from &&
          ref.to - nameFrom(ref) === key.length &&
          nameText(ref.node, state.doc) === key &&
          isName(tree, ref.node, state.doc) &&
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
/** Whether `target` is declared inside `proc` (excluding the procedure's own header name). */
const isProcedureLocal = (proc: SyntaxNode | null, target: number | string): boolean =>
  Boolean(
    proc &&
    typeof target === 'number' &&
    proc.from <= target &&
    target < proc.to &&
    headerName(proc.firstChild)?.from !== target,
  );

export function occurrences(
  state: EditorState,
  node: SyntaxNode,
  ranges?: readonly Range[],
): SyntaxNode[] {
  const tree = syntaxTree(state);
  const resolver = new Resolver(state);
  const target = resolver.identity(node);
  // A name a procedure body declares occurs only in it; its header name is visible outside.
  const proc = procedureAt(tree, node.to);
  const local = isProcedureLocal(proc, target);
  const area = local && proc ? proc : tree.topNode;
  const key = nameText(node, state.doc);
  // A method's parameter occurs only in its declaration and the method's implementations; a
  // procedure's own name is none, and the class needs no reading for it.
  const method = typeof target === 'number' && !local ? parameterOwner(state, target, key) : null;
  const implementing = method === null ? null : implementations(state, method);
  const keep = (n: SyntaxNode) =>
    (!implementing || n.from === target || implementing(n) || resolver.callOf(n) !== null) &&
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

/**
 * Whether a name is in an implementation of the method `method`: `METHOD m`, `METHOD zif~m`, or
 * `METHOD a` in a class that declares `ALIASES a FOR zif~m`. What a block is, is read once.
 */
function implementations(state: EditorState, method: string): (node: SyntaxNode) => boolean {
  const tree = syntaxTree(state);
  const blocks = new Map<number, boolean>();
  return (node) => {
    let block = node.parent;
    while (block && !PROCEDURES.has(block.name)) block = block.parent;
    if (block?.name !== 'MethodBlock') return false;
    let found = blocks.get(block.from);
    if (found === undefined)
      blocks.set(block.from, (found = implementsMethod(tree, block, method, state.doc)));
    return found;
  };
}

/** The alias target for `name` on `owner` or its lineage, if any. */
function aliasTarget(place: Place, owner: string | undefined, name: string): string | undefined {
  for (const info of lineage(place, owner)) {
    const alias = classScope(place, info).aliases.get(name);
    if (alias !== undefined) return alias;
  }
  return undefined;
}

/** Whether `key` on `owner` aliases (directly or transitively) to `method`. */
function aliasesToMethod(
  place: Place,
  owner: string | undefined,
  key: string,
  method: string,
): boolean {
  const visited = new Set<string>();
  let currentOwner = owner;
  let current = key;
  for (;;) {
    const visitKey = `${currentOwner ?? ''}~${current}`;
    if (visited.has(visitKey)) return false;
    visited.add(visitKey);
    const alias = aliasTarget(place, currentOwner, current);
    if (alias === undefined) return false;
    const parts = alias.split('~');
    const target = parts.at(-1);
    if (target === method) return true;
    if (parts.length < 2 || !target) return false;
    currentOwner = parts.at(-2);
    current = target;
  }
}

/** Whether a METHOD block implements the method `method`: see implementations. */
function implementsMethod(tree: Tree, block: SyntaxNode, method: string, doc: Text): boolean {
  const name = headerName(block.firstChild);
  if (!name) return false;
  const end = chainEnd(name);
  const key = lowerText(end, doc);
  if (key === method) return true;
  // At the block's start the place has its class but not the block's own names.
  const place = placeAt(tree, block.from, doc);
  const qualified =
    end.to > name.to ? doc.sliceString(name.from, end.to).toLowerCase().split('~') : null;
  const owner = qualified ? qualified.at(-2) : ownerKey(place);
  return aliasesToMethod(place, owner, key, method);
}

/** The declaration of the name `node` refers to, if the document has it: see occurrences. */
export function declarationOf(state: EditorState, node: SyntaxNode): SyntaxNode | null {
  const identity = new Resolver(state).identity(node);
  return typeof identity === 'number' ? syntaxTree(state).resolve(identity, 1) : null;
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
