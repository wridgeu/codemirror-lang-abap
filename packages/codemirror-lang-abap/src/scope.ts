// What a document declares, read from the syntax tree: the names of a scope (the global one, a
// procedure body, a class or interface definition) with their completion types and declaring
// nodes, what their declarations say of their types, and the classes, their members and method
// parameters. resolve.ts reads names through it.
import type { Completion } from '@codemirror/autocomplete';
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree, TreeCursor } from '@lezer/common';

import {
  CHAIN,
  CONSTRUCTORS,
  DEFINITIONS,
  nameFrom,
  NAMES,
  PROCEDURES,
  SELECTORS,
} from './nodes.ts';
import { meaningful, nextOf, prevOf } from './siblings.ts';

/**
 * What a declaration says of a name's type, as far as the document tells. Names lower-cased; a
 * name may be a chain of names and selectors (`lcl=>ty_s`, `lif~tt`, `ls-comp`, `lo->get`).
 */
export interface Typing {
  /** The name as declared, for a structure component. */
  label?: string;
  /** Where the declaring name starts, relative to its scope: for structure components. */
  at?: number;
  /** `TYPE REF TO name`, `NEW name( )`, `CAST name( )`, `REF name( )`: a class, an interface or a data type. */
  ref?: string;
  /**
   * With `ref`: it names a data object, the reference points to data of its type (a table's line):
   * `LOOP AT tab REFERENCE INTO DATA(x)`, `REF #( name )`.
   */
  refData?: boolean;
  /** `TYPE name`, `TYPE TABLE OF name`, `VALUE name( )`: a table type stands for its line. */
  type?: string;
  /**
   * `LIKE name`, `LIKE LINE OF name`, `LOOP AT name INTO DATA(x)`, `DATA(x) = name`: typed as a
   * data object; a chain ending in a call (`DATA(x) = lo->name( )`) as the method's RETURNING
   * parameter.
   */
  like?: string;
  /** BEGIN OF ... END OF: the components, by lower-cased name. */
  components?: Map<string, Typing>;
  /** INCLUDE TYPE / INCLUDE STRUCTURE inside BEGIN OF ... END OF: components taken over. */
  includes?: Include[];
  /** Whether `type` came from an Open SQL `FROM <table>` source (never shadowed by a data object). */
  externalType?: boolean;
}

/** `INCLUDE TYPE name [RENAMING WITH SUFFIX suffix]` in a structure. */
export interface Include {
  typing: Typing;
  /** The suffix as written, '' without one. */
  suffix: string;
  /** How many components the structure has before it. */
  index: number;
}

/**
 * Who sees a class member: its section. Interface members are public, in a class that lists the
 * interface in its PROTECTED or PRIVATE SECTION that section's.
 */
type Visibility = 'public' | 'protected' | 'private';

/** A class or interface member, as completion offers it after `->` or `=>`. */
export interface Member {
  option: Completion;
  /** CLASS-DATA, CLASS-METHODS, CONSTANTS, TYPES, CLASS-EVENTS: reachable with `=>`. */
  isStatic: boolean;
  visibility: Visibility;
  /** Where its name starts, relative to the class or interface block. */
  at: number;
}

/** The parameters of a method, as its METHODS declaration gives them. */
interface MethodParameters {
  options: Completion[];
  /** Typings by lower-cased name. */
  data: Map<string, Typing>;
  /** The start of each parameter's name, relative to the class or interface block. */
  declared: Map<string, number>;
  /** The RETURNING parameter, lower-cased. */
  returning?: string;
}

/** A class or interface definition. */
export interface ClassInfo {
  label: string;
  /** The start of the ClassBlock or InterfaceBlock, whose scope holds the members. */
  from: number;
  /** INHERITING FROM, lower-cased. */
  parent?: string | undefined;
  /** FRIENDS / GLOBAL FRIENDS, lower-cased. */
  friends: string[];
}

/**
 * The namespaces ABAP keeps names in: data objects (with a class's components, which share one),
 * data types, classes and interfaces, and procedures called by name alone (FORM, FUNCTION,
 * MODULE). A name in one never hides one in another: `DATA foo TYPE foo` and `PERFORM foo` may
 * name three declarations.
 */
export type Namespace = 'data' | 'type' | 'class' | 'procedure';

export const NAMESPACES: readonly Namespace[] = ['data', 'type', 'class', 'procedure'];

/** The declarations of a scope. */
export interface Scope {
  /** Declared names as completion offers them, by lower-cased name: the first spelling. */
  names: Map<string, Completion>;
  /**
   * Global scope: the names of the methods classes and interfaces declare, by lower-cased name.
   * Completion offers them, but they declare nothing outside their class.
   */
  methods: Map<string, Completion>;
  /**
   * The start of the first declaring name of each name, by namespace and lower-cased name (a
   * block's own name aside), relative to the scope's root node: scopes are kept with a block's
   * tree, which an edit before the block moves. Global scope: absolute.
   */
  declared: Record<Namespace, Map<string, number>>;
  /**
   * Where code starts to see a name, by its start in `declared`, relative like `declared`: an
   * inline declaration's (`DATA(x)`) after its statement, a declaring statement's after its item
   * (`DATA x LIKE x`). Block headers' names are seen from their start on.
   */
  visible: Map<number, number>;
  /** Classes `declared` has from a forward declaration (`CLASS c DEFINITION DEFERRED`) only. */
  forward: Set<string>;
  /**
   * The start of every name the scope declares, relative to its root: also parameters and
   * structure components, which `declared` leaves out. Empty for the global scope.
   */
  declaring: Set<number>;
  /** Typings of data: variables, parameters, attributes, field symbols, constants. */
  data: Map<string, Typing>;
  /** Typings of TYPES. */
  types: Map<string, Typing>;
  /** Global scope: where the positions in each typing count from, its top-level node's start. */
  bases: Map<Typing, number>;
  /** Global scope: the class and interface definitions, by lower-cased name. */
  classes: Map<string, ClassInfo>;
  /** Class scope: the members. */
  members: Member[];
  /** Class scope: the members, by lower-cased name (first declaration kept). */
  membersByName: Map<string, Member>;
  /** Class scope: the interfaces it implements (INTERFACES), lower-cased, with their section. */
  interfaces: { name: string; visibility: Visibility }[];
  /** Class scope: what its aliases stand for, by lower-cased name: `ALIASES a FOR lif~m`, `lif~m`. */
  aliases: Map<string, string>;
  /** Class scope: parameters by lower-cased method name, of methods that have any. */
  parameters: Map<string, MethodParameters>;
}

// Statements that declare names, by their first keyword, with the completion type of the names.
const DECLARING = new Map([
  ...[
    'data',
    'class-data',
    'statics',
    'parameters',
    'parameter',
    'select-options',
    'ranges',
    'field-symbols',
    'tables',
    'nodes',
    'events',
    'class-events',
    'aliases',
  ].map((word): [string, string] => [word, 'variable']),
  ['constants', 'constant'],
  ['types', 'type'],
  ['methods', 'method'],
  ['class-methods', 'method'],
  ['interfaces', 'interface'],
  ['interface', 'interface'],
  ['class', 'class'],
]);
// Blocks whose header declares a name, by the header's first node, with its completion type and
// namespace (a macro's name stands where a data object's would: first in a statement).
const HEADERS = new Map<string, [string, Namespace]>([
  ['CLASS', ['class', 'class']],
  ['INTERFACE', ['interface', 'class']],
  ['METHOD', ['method', 'data']],
  ['FORM', ['function', 'procedure']],
  ['FUNCTION', ['function', 'procedure']],
  ['MODULE', ['function', 'procedure']],
  ['DEFINE', ['function', 'data']],
]);
// Class members by declaring keyword: completion type and whether `=>` reaches them.
const MEMBERS = new Map<string, [string, boolean]>([
  ['data', ['property', false]],
  ['class-data', ['property', true]],
  ['constants', ['constant', true]],
  ['types', ['type', true]],
  ['methods', ['method', false]],
  ['class-methods', ['method', true]],
  ['events', ['event', false]],
  ['class-events', ['event', true]],
  // An alias takes the kind of what it stands for when read (resolve.ts declaredMembers).
  ['aliases', ['method', false]],
]);
const METHODS = new Set(['methods', 'class-methods']);
// Declarations with a parameter list, kept by name: a class's methods and events share one
// namespace, so an event's parameters sit next to the methods' (RAISE EVENT e EXPORTING p = 1).
const SIGNATURES = new Set([...METHODS, 'events', 'class-events']);
// Statements that only name a class or interface declared elsewhere: `CLASS c DEFINITION DEFERRED`.
const FORWARD = new Set(['class', 'interface']);
// The parameter sections of METHODS and EVENTS: the keyword a parameter is visited with.
const SECTIONS = new Set(['importing', 'exporting', 'changing', 'returning']);
// Statements that declare a range table: `SELECT-OPTIONS s FOR f`, `RANGES r FOR f`.
const RANGES = new Set(['select-options', 'ranges']);
// The keyword `INCLUDE TYPE name` in a structure is visited with: no name of its own.
const INCLUDE = 'include';
// FORM parameters follow these keywords, a name or `VALUE( )`.
const FORM_PARAMETER_AFTER = new Set(['using', 'changing', 'tables']);
// Constructor operators whose type is a class (the others name a data type).
const REF_OPERATORS = new Set(['new', 'cast']);

/** A declared name: its node, completion type and the declaring statement's keyword ('' else). */
type Visit = (node: SyntaxNode, type: string, keyword: string) => void;

/** A node's text, lower-cased. */
export const lowerText = (node: SyntaxNode, doc: Text): string =>
  doc.sliceString(node.from, node.to).toLowerCase();

/** Whether `node` is a keyword spelled `word` (lower case). */
export const isWord = (node: SyntaxNode | null, word: string, doc: Text): boolean =>
  node?.name === 'Keyword' && lowerText(node, doc) === word;

/** Whether `group` is a completed, non-empty table expression `[ ... ]` (not `tab[]`). */
export function isTableIndex(group: SyntaxNode | null): group is SyntaxNode {
  if (group?.name !== 'BracketGroup' || group.lastChild?.name !== ']') return false;
  const inner = group.firstChild && nextOf(group.firstChild);
  return inner !== null && inner.from < group.lastChild.from;
}

/** Whether `node` is a `@<fs>` field-symbol host expression that can root a selector chain. */
const isFieldSymbolHost = (node: SyntaxNode): boolean =>
  node.name === 'HostExpression' &&
  node.firstChild?.name === 'HostMarker' &&
  node.lastChild?.name === 'FieldSymbol';

/** Whether `node` is a chain operand (name, field symbol, or `@<fs>` host, not a selector). */
export const isChainOperand = (node: SyntaxNode | null): boolean =>
  !!node && ((CHAIN.has(node.name) && !SELECTORS.has(node.name)) || isFieldSymbolHost(node));

const isChainContinuation = (node: SyntaxNode | null): boolean =>
  !!node && (SELECTORS.has(node.name) || isTableIndex(node));

/** Whether `group` is a call `( )` or table expression `[ ... ]` inside a selector chain. */
function groupInChain(group: SyntaxNode): boolean {
  const prev = group.prevSibling;
  const next = group.nextSibling;
  if (!prev || !next || prev.to !== group.from || next.from !== group.to) return false;
  if (!isChainContinuation(next)) return false;
  if (group.name === 'ParenGroup') return isChainOperand(prev);
  return (
    isTableIndex(group) &&
    (isChainOperand(prev) || prev.name === 'ParenGroup' || isTableIndex(prev))
  );
}

/** Whether `node` continues a chain: a name, a selector, a `@<fs>` host, or a call/table-index group before one. */
const inChain = (node: SyntaxNode): boolean =>
  CHAIN.has(node.name) || isFieldSymbolHost(node) || groupInChain(node);

/** The last token of the chain that starts at `node` (`lcl=>ty` from `lcl`, through `m( )->`, `t[ 1 ]-`). */
export function chainEnd(node: SyntaxNode): SyntaxNode {
  let end = node;
  for (let n = node.nextSibling; n && inChain(n) && n.from === end.to; n = n.nextSibling) end = n;
  return end;
}

/** The first token of the chain that ends with `node`: `lcl` of `lcl=>create( )->get`, `t` of `t[ 1 ]-c`. */
export function chainStart(node: SyntaxNode): SyntaxNode {
  let first = node;
  for (let n = node.prevSibling; n && inChain(n) && n.to === first.from; n = n.prevSibling)
    first = n;
  return first;
}

const chainPart = (node: SyntaxNode, doc: Text): string => {
  if (node.name === 'ParenGroup') return '( )';
  if (node.name === 'BracketGroup') return '[ ]';
  if (isFieldSymbolHost(node)) return doc.sliceString(node.lastChild!.from, node.lastChild!.to);
  return doc.sliceString(nameFrom(node, doc), node.to);
};

/**
 * The text of the chain from `first` to `last`, as typed but with call arguments and table
 * expressions normalized (`lcl=>create( )->get`, `lt[ ]-comp`), and the constructor operator
 * before a class it calls on (`NEW lcl( )->run`, `CAST lif( x )->run`).
 */
export function chainOf(first: SyntaxNode, last: SyntaxNode, doc: Text): string {
  let text = '';
  for (let n: SyntaxNode | null = first; n; n = n.nextSibling) {
    text += chainPart(n, doc);
    if (n.to >= last.to) break;
  }
  const word =
    first.to < last.to && first.nextSibling?.name === 'ParenGroup' ? prevOf(first) : null;
  const operator = word?.name === 'Keyword' ? doc.sliceString(word.from, word.to) : '';
  return REF_OPERATORS.has(operator.toLowerCase()) ? `${operator} ${text}` : text;
}

/** The text of the chain that starts at `node` (to `last`), lower-cased: `lcl=>ty_s`. */
const chainText = (node: SyntaxNode, doc: Text, last = chainEnd(node)): string =>
  chainOf(node, last, doc).toLowerCase();

/** The end of the operand that starts at `node`: its chain, and the call that ends it (`get( )`). */
export function operandEnd(node: SyntaxNode): SyntaxNode {
  const end = chainEnd(node);
  const group = end.nextSibling;
  return group?.name === 'ParenGroup' && group.from === end.to ? group : end;
}

/** Whether TYPE or LIKE follows the name: `name TYPE i`, a declared name. */
function typed(node: SyntaxNode, doc: Text): boolean {
  const next = nextOf(node);
  return isWord(next, 'type', doc) || isWord(next, 'like', doc);
}

/** The nodes from `node` on, with the nodes inside BEGIN OF ... END OF in their place. */
function flat(node: SyntaxNode | null, out: SyntaxNode[] = []): SyntaxNode[] {
  for (node = meaningful(node); node; node = nextOf(node)) {
    if (node.name === 'StructBlock') flat(node.firstChild, out);
    else out.push(node);
  }
  return out;
}

/** Whether `prev` is `MESH` right after `BEGIN OF`. */
const isBeginMesh = (prev: SyntaxNode, before: SyntaxNode | null, doc: Text): boolean =>
  isWord(prev, 'mesh', doc) && before?.name === 'Keyword' && prevOf(before)?.name === 'BEGIN';

/**
 * Whether a name after `prev` (and `before` it) starts a declaration: `DATA: a, BEGIN OF b`,
 * `TYPES BEGIN OF MESH m`, and `DATA c` after the period of `DATA BEGIN OF s.`.
 */
function heads(
  prev: SyntaxNode,
  before: SyntaxNode | null,
  keyword: SyntaxNode,
  doc: Text,
): boolean {
  if (prev.name === ',' || prev.name === ':' || prev === keyword) return true;
  if (prev.name !== 'Keyword') return false;
  return before?.name === 'BEGIN' || before?.name === '.' || isBeginMesh(prev, before, doc);
}

/** Whether a name is that of its structure: `BEGIN OF name` or `BEGIN OF MESH name`. */
function structName(node: SyntaxNode, doc: Text): boolean {
  const prev = prevOf(node);
  if (prev?.name !== 'Keyword') return false;
  const before = prevOf(prev);
  return before?.name === 'BEGIN' || isBeginMesh(prev, before, doc);
}

/** The `StructBlock` that `END OF [ENUM|MESH] name` closes, if any. */
function closedStruct(node: SyntaxNode, hasModifier: boolean): SyntaxNode | null {
  const prev = prevOf(node);
  const of = hasModifier && prev ? prevOf(prev) : prev;
  const block = of && prevOf(of);
  return block?.name === 'StructBlock' && block.lastChild?.name === 'END' ? block : null;
}

/** The name after `BEGIN OF` (or `BEGIN OF MESH` when `isMesh`) in `block`. */
function structOpening(block: SyntaxNode, isMesh: boolean, doc: Text): SyntaxNode | null {
  const opening = nextOf(block.firstChild as SyntaxNode);
  const next = opening && nextOf(opening);
  if (!next) return null;
  const name = isMesh && isWord(next, 'mesh', doc) ? nextOf(next) : next;
  return name && NAMES.has(name.name) && structName(name, doc) ? name : null;
}

/** The name a structure's `END OF [ENUM|MESH] name` closes: the one after its BEGIN OF. */
export function openingName(node: SyntaxNode, doc: Text): SyntaxNode | null {
  const prev = prevOf(node);
  const isEnum = isWord(prev, 'enum', doc);
  const isMesh = isWord(prev, 'mesh', doc);
  const block = closedStruct(node, isEnum || isMesh);
  if (!block) return null;
  return isEnum ? (enumOf(block, doc)?.name ?? null) : structOpening(block, isMesh, doc);
}

/** Whether a name is a component of a structure, between its BEGIN OF and END OF (one inside too). */
function isComponent(node: SyntaxNode, doc: Text): boolean {
  const block = node.parent;
  return (structName(node, doc) ? block?.parent : block)?.name === 'StructBlock';
}

/** `BEGIN OF ENUM name [STRUCTURE s]`: the enumerated type's name and its structure's. */
interface Enumeration {
  name: SyntaxNode;
  structure: SyntaxNode | null;
}

/** The name after `node` if that is the keyword `word`: `ENUM name`, `STRUCTURE s`. */
function nameAfterWord(node: SyntaxNode | null, word: string, doc: Text): SyntaxNode | null {
  const next = node && isWord(node, word, doc) ? nextOf(node) : null;
  return next && NAMES.has(next.name) ? next : null;
}

/** The enumeration a StructBlock declares, if it is `BEGIN OF ENUM`. */
function enumOf(block: SyntaxNode, doc: Text): Enumeration | null {
  const of = block.firstChild && nextOf(block.firstChild);
  const name = nameAfterWord(of && nextOf(of), 'enum', doc);
  return name && { name, structure: nameAfterWord(nextOf(name), 'structure', doc) };
}

/** The parameter in `VALUE(name)` / `REFERENCE(name)`: not the class of `RAISING RESUMABLE(cx)`. */
const parenthesized = (node: SyntaxNode, prev: SyntaxNode, doc: Text): SyntaxNode | null =>
  node.name === 'ParenGroup' && (isWord(prev, 'value', doc) || isWord(prev, 'reference', doc))
    ? node.getChild('Identifier')
    : null;

/** Where a METHODS or EVENTS statement's names stand: the section and whether untyped (FOR EVENT). */
interface Section {
  word: string;
  mode: 'typed' | 'handler';
}

const INITIAL_SECTION: Section = { word: '', mode: 'typed' };

/** Follows a declaring statement's keyword or `,` into the section it opens. */
function nextSection(node: SyntaxNode, prev: SyntaxNode, section: Section, doc: Text): Section {
  if (node.name === ',') return INITIAL_SECTION;
  // The parser may read a section's keyword as a name: `IMPORTING is TYPE t`.
  const word = node.name === 'Keyword' || node.name === 'Identifier' ? lowerText(node, doc) : '';
  if (SECTIONS.has(word)) return { ...section, word };
  if (word === 'raising' || word === 'exceptions') return { ...section, word: '' };
  return word === 'event' && isWord(prev, 'for', doc) ? { ...section, mode: 'handler' } : section;
}

/**
 * The parameter name in `IMPORTING p TYPE i`, `RETURNING VALUE(r) TYPE i`, and an event handler's
 * `IMPORTING sender`, which has no type.
 */
function parameterName(node: SyntaxNode, prev: SyntaxNode, section: Section, doc: Text) {
  if (node.name !== 'Identifier') return parenthesized(node, prev, doc);
  if (section.word && section.mode === 'handler') return node;
  return typed(node, doc) ? node : null;
}

/** Visits what `INCLUDE TYPE name` in a structure takes over (no name of its own), and enum names. */
function visitPart(node: SyntaxNode, doc: Text, visit: Visit): void {
  if (node.name === 'BEGIN') return visitEnum(node, doc, visit);
  if (node.parent?.name !== 'StructBlock' || !isWord(node, INCLUDE, doc)) return;
  const how = nextOf(node);
  const target = how && nextOf(how);
  if (target && NAMES.has(target.name)) visit(target, 'type', INCLUDE);
}

/** Visits the names of `BEGIN OF ENUM e [STRUCTURE s]` at `begin`: its values are listed. */
function visitEnum(begin: SyntaxNode, doc: Text, visit: Visit): void {
  const enumeration = begin.parent && enumOf(begin.parent, doc);
  if (enumeration) visit(enumeration.name, 'type', 'types');
  if (enumeration?.structure) visit(enumeration.structure, 'constant', 'constants');
}

/** Whether `node` is the interface prefix of `METHODS lif~m REDEFINITION`. */
const isInterfaceMethodPrefix = (declaring: string, node: SyntaxNode): boolean =>
  METHODS.has(declaring) && nextOf(node)?.name === 'InterfaceSelector';

const isDeclaredHead = (node: SyntaxNode, declaring: string) =>
  NAMES.has(node.name) || (METHODS.has(declaring) && node.name === 'Keyword');

/**
 * The names a declaring statement declares: the first name of each chained part (`DATA: a, b`,
 * `BEGIN OF s`, `DATA x(10)`), parameters (`IMPORTING p TYPE i`, `RETURNING VALUE(r)`), the
 * names of `BEGIN OF ENUM` and what INCLUDE takes over. Not the types after TYPE.
 */
function declarations(keyword: SyntaxNode, type: string, doc: Text, visit: Visit): void {
  const declaring = lowerText(keyword, doc);
  const nodes = flat(keyword.nextSibling, [keyword]);
  let section = INITIAL_SECTION;
  for (const [i, node] of nodes.entries()) {
    const prev = nodes[i - 1];
    if (!prev) continue;
    section = nextSection(node, prev, section, doc);
    visitPart(node, doc, visit);
    if (isDeclaredHead(node, declaring) && heads(prev, nodes[i - 2] ?? null, keyword, doc)) {
      if (!isInterfaceMethodPrefix(declaring, node)) visit(node, type, declaring);
      continue;
    }
    const parameter = parameterName(node, prev, section, doc);
    // A typed parameter before any section belongs to IMPORTING.
    if (parameter) visit(parameter, 'variable', section.word || 'importing');
  }
}

/**
 * Visits the names the statement at `cursor` declares. Whether to look inside it (for inline
 * declarations). Peeks at the first child with the cursor: most statements declare nothing, and a
 * node object per statement would cost more than the rest of the scan.
 */
function statement(cursor: TreeCursor, doc: Text, visit: Visit): boolean {
  if (!cursor.firstChild()) return false;
  const type =
    cursor.name === 'Keyword'
      ? DECLARING.get(doc.sliceString(cursor.from, cursor.to).toLowerCase())
      : undefined;
  const keyword = type && cursor.node;
  cursor.parent();
  if (!type || !keyword) return true;
  declarations(keyword, type, doc, visit);
  return false;
}

/** The parameters of a FORM header: `USING p VALUE(q) CHANGING r TYPE i TABLES t`. */
function formParameters(name: SyntaxNode, doc: Text, visit: Visit): void {
  let inKey = false;
  for (let node = nextOf(name), prev = name; node; prev = node, node = nextOf(node)) {
    if (isWord(node, 'raising', doc)) return;
    if (node.name === 'Keyword') {
      inKey = lowerText(node, doc) === 'key';
      continue;
    }
    const value = parenthesized(node, prev, doc);
    if (value) {
      inKey = false;
      visit(value, 'variable', '');
      continue;
    }
    if (node.name !== 'Identifier') continue;
    if (inKey && !typed(node, doc)) continue;
    inKey = false;
    const after =
      prev.name === 'Keyword'
        ? FORM_PARAMETER_AFTER.has(lowerText(prev, doc))
        : !SELECTORS.has(prev.name);
    if (after) visit(node, 'variable', '');
  }
}

/**
 * The name after a block header's opening keyword, past comments: `m` of `METHOD " note
 * m.`, `zif` of `METHOD zif~m.`. Every reader of a block's name reads it here.
 */
export function headerName(head: SyntaxNode | null | undefined): SyntaxNode | null {
  const first = head?.firstChild;
  const name = first && nextOf(first);
  return name && NAMES.has(name.name) ? name : null;
}

/** Whether a block header names an implementation rather than declaring a new symbol. */
function isImplementationHeader(first: SyntaxNode, name: SyntaxNode, doc: Text): boolean {
  const after = nextOf(name);
  return (
    after?.name === 'InterfaceSelector' ||
    (first.name === 'CLASS' && isWord(after, 'implementation', doc))
  );
}

/**
 * Visits the name a block header declares (CLASS, INTERFACE, METHOD, FORM, FUNCTION, MODULE,
 * DEFINE), and with `parameters` those of a FORM. Whether to look inside it (other headers:
 * inline declarations).
 */
function header(node: SyntaxNode, doc: Text, visit: Visit, parameters: boolean): boolean {
  const first = node.firstChild;
  const type = first && HEADERS.get(first.name)?.[0];
  if (!type) return true;
  const name = headerName(node);
  if (!name || isImplementationHeader(first, name, doc)) return false;
  visit(name, type, '');
  if (parameters && first.name === 'FORM') formParameters(name, doc, visit);
  return false;
}

/**
 * Visits the names declared under `root`: those of declaring statements (DATA, TYPES, METHODS,
 * ...), block headers (CLASS, FORM, ...), inline declarations and field symbols. Unless `local`
 * (for the global scope) it leaves procedure bodies out but visits their names.
 */
function walk(root: SyntaxNode, local: boolean, doc: Text, visit: Visit): void {
  const cursor = root.cursor();
  for (let depth = 0; ; depth++) {
    if (!enter(cursor, local, doc, visit) || !cursor.firstChild()) {
      // Next node: a sibling, or that of a parent; never beyond the root node.
      while (depth > 0 && !cursor.nextSibling()) {
        cursor.parent();
        depth--;
      }
      if (depth === 0) return;
      depth--;
    }
  }
}

/** Visits what the node at `cursor` declares. Whether to look inside it. */
function enter(cursor: TreeCursor, local: boolean, doc: Text, visit: Visit): boolean {
  const name = cursor.name;
  if (name === 'Statement') return statement(cursor, doc, visit);
  if (name === 'BlockHeader') return header(cursor.node, doc, visit, local);
  if (!local && (DEFINITIONS.has(name) || PROCEDURES.has(name))) {
    outline(cursor, doc, visit);
    return false;
  }
  // `DATA(x)`, `FIELD-SYMBOL(<x>)`: other field symbols are uses (`ASSIGN a TO <x>`).
  if (name === 'VariableDefinition') visit(cursor.node, 'variable', '');
  else if (name === 'FieldSymbol' && cursor.node.parent?.name === 'InlineDeclaration')
    visit(cursor.node, 'variable', '');
  return true;
}

/**
 * Visits the names a block the global scope does not enter gives it: those of a class or
 * interface and its methods, of a FORM, function module or dialog module. A METHOD only repeats
 * the name of its METHODS declaration.
 */
function outline(cursor: TreeCursor, doc: Text, visit: Visit): void {
  if (DEFINITIONS.has(cursor.name)) definitionNames(cursor, doc, visit);
  else if (cursor.name !== 'MethodBlock' && cursor.firstChild()) {
    header(cursor.node, doc, visit, false);
    cursor.parent();
  }
}

/**
 * Visits the names a class or interface (at `cursor`) gives the global scope: its own and those
 * of its methods. Reads statement by statement with the cursor, looking inside METHODS ones only:
 * class definitions make up most of a large program, and their other declarations are members.
 */
function definitionNames(cursor: TreeCursor, doc: Text, visit: Visit): void {
  if (!cursor.firstChild()) return;
  do {
    const name = cursor.name;
    if (name === 'BlockHeader') header(cursor.node, doc, visit, false);
    else if (name === 'SectionBlock') definitionNames(cursor, doc, visit);
    else if (name === 'Statement') methodNames(cursor, doc, visit);
  } while (cursor.nextSibling());
  cursor.parent();
}

/** Visits the method names of the METHODS / CLASS-METHODS statement at `cursor`. */
function methodNames(cursor: TreeCursor, doc: Text, visit: Visit): void {
  if (!cursor.firstChild()) return;
  const text = cursor.name === 'Keyword' ? doc.sliceString(cursor.from, cursor.to) : '';
  const keyword = METHODS.has(text.toLowerCase()) ? cursor.node : null;
  cursor.parent();
  if (!keyword) return;
  const declaring = text.toLowerCase();
  let prev = keyword;
  for (let node = nextOf(keyword); node; node = nextOf(node)) {
    if (
      isDeclaredHead(node, declaring) &&
      heads(prev, null, keyword, doc) &&
      nextOf(node)?.name !== 'InterfaceSelector'
    ) {
      visit(node, 'method', declaring);
    }
    prev = node;
  }
}

/** The class or interface definition a declaration belongs to, if any (not for block headers). */
function definitionOf(node: SyntaxNode): SyntaxNode | null {
  for (let n = node.parent; n; n = n.parent) {
    if (DEFINITIONS.has(n.name)) return n;
    if (n.name === 'BlockHeader' || n.name === 'Program' || PROCEDURES.has(n.name)) return null;
  }
  return null;
}

/** The names after `start`'s next keyword `word` among its siblings, up to `,` or `.`. */
function namesAfter(start: SyntaxNode, word: string, doc: Text): SyntaxNode[] {
  let node = nextOf(start);
  while (node && node.name !== ',' && node.name !== '.' && !isWord(node, word, doc))
    node = nextOf(node);
  const found: SyntaxNode[] = [];
  for (node = node && nextOf(node); node && NAMES.has(node.name); node = nextOf(node))
    found.push(node);
  return found;
}

/** The node after a name, past `(10)` (`name(10) TYPE c`) and out of `VALUE(name)`. */
function afterName(node: SyntaxNode): SyntaxNode | null {
  const next = nextOf(node.parent?.name === 'ParenGroup' ? node.parent : node);
  return next?.name === 'ParenGroup' ? nextOf(next) : next;
}

/** The lines of a range table of `line`: SIGN, OPTION, LOW and HIGH. */
function rangeOf(line: Typing): Typing {
  const component = (label: string, typing?: Typing): [string, Typing] => [
    label,
    { ...typing, label },
  ];
  return {
    components: new Map([
      component('sign'),
      component('option'),
      component('low', line),
      component('high', line),
    ]),
  };
}

/** Builds a `Typing` from a parsed target name and `TYPE`/`LIKE`/`REF`/`RANGE` flags. */
function makeTyping(target: string, like: boolean, ref: boolean, range: boolean): Typing {
  if (ref) return like ? { ref: target, refData: true } : { ref: target };
  const typing = like ? { like: target } : { type: target };
  return range ? rangeOf(typing) : typing;
}

/** The type named after `TYPE` / `LIKE` (`keyword`): `REF TO c`, `TABLE OF t`, `RANGE OF x`. */
function typeTarget(keyword: SyntaxNode, how: string, doc: Text): Typing | undefined {
  let ref = false;
  let range = false;
  let next = nextOf(keyword);
  for (; next?.name === 'Keyword'; next = nextOf(next)) {
    const word = lowerText(next, doc);
    ref ||= word === 'ref';
    range ||= word === 'range';
  }
  if (!next || !NAMES.has(next.name)) return undefined;
  return makeTyping(chainText(next, doc), how === 'like', ref, range);
}

/** What follows TYPE or LIKE after a name: `TYPE REF TO c`, `TYPE TABLE OF t`, `LIKE LINE OF x`. */
function typeClause(node: SyntaxNode, doc: Text): Typing | undefined {
  const next = afterName(node);
  const how = next?.name === 'Keyword' ? lowerText(next, doc) : '';
  return next && (how === 'type' || how === 'like') ? typeTarget(next, how, doc) : undefined;
}

/** `SELECT-OPTIONS s FOR f`, `RANGES r FOR f`: a range table of `f`. */
function rangeFor(node: SyntaxNode, doc: Text): Typing | undefined {
  const [field] = namesAfter(node, 'for', doc);
  return field && rangeOf({ like: chainText(field, doc) });
}

/** Whether a call's parentheses sit inside the chain from `first` to `last`, before a selector. */
function hasChainCall(first: SyntaxNode, last: SyntaxNode): boolean {
  for (let n: SyntaxNode | null = first; n && n.to <= last.to; n = n.nextSibling) {
    if (n.name === 'ParenGroup') return n.to < last.to;
  }
  return false;
}

/** Whether `node` starts a data-object chain (not a bare selector). */
function startsChain(node: SyntaxNode | null): node is SyntaxNode {
  return Boolean(node && CHAIN.has(node.name) && !SELECTORS.has(node.name));
}

type EndCheck = (after: SyntaxNode | null) => boolean;
const endsStatement: EndCheck = (after) => !after || after.name === '.';

/** `REF #( x )` at the `#`: a reference to the data object `x`, if it is one alone. */
function referenced(hash: SyntaxNode, doc: Text, ends: EndCheck): Typing | undefined {
  const group = nextOf(hash);
  if (group?.name !== 'ParenGroup' || !ends(nextOf(group))) return undefined;
  const first = group.firstChild && nextOf(group.firstChild);
  if (!startsChain(first)) return undefined;
  const end = operandEnd(first);
  return afterOperand(end)?.name === ')'
    ? { ref: chainText(first, doc, end), refData: true }
    : undefined;
}

/** The typing of a chained constructor call (`NEW c( )->m( )`, `VALUE s( )-comp`). */
function chainedConstructed(word: string, text: string): Typing | undefined {
  if (REF_OPERATORS.has(word)) return { like: text };
  return word === 'ref' ? undefined : { type: text.replace('( )', '') };
}

/** The typing of a constructor expression (`word target( ... )` or chained `target( )->...`). */
export function constructed(
  word: string,
  target: SyntaxNode,
  doc: Text,
  ends: EndCheck = endsStatement,
): Typing | undefined {
  if (word === 'ref' && doc.sliceString(target.from, target.to) === '#')
    return referenced(target, doc, ends);
  const end = NAMES.has(target.name) ? aloneOperand(target, ends) : null;
  if (!end) return undefined;
  if (hasChainCall(target, end)) return chainedConstructed(word, chainText(target, doc, end));
  if (end.name !== 'ParenGroup') return undefined;
  const name = chainText(target, doc, end.prevSibling!);
  return REF_OPERATORS.has(word) || word === 'ref' ? { ref: name } : { type: name };
}

/**
 * The typing of what follows `=`: a constructor expression (`NEW c( )`, `CAST c( )`, `REF t( x )`,
 * `REF #( x )`, `VALUE t( )`, `CONV t( )`), or a data object, table expression or method call
 * alone (`= gs`, `= lt[ 1 ]`, `= lo->attr`, `= lcl=>create( )`, `= NEW lcl( )->get( )`).
 * Undefined for other expressions.
 */
function assigned(operator: SyntaxNode, doc: Text): Typing | undefined {
  const first = nextOf(operator);
  if (first?.name !== 'Keyword') {
    const end = first && aloneOperand(first);
    return end ? { like: chainText(first, doc, end) } : undefined;
  }
  const word = lowerText(first, doc);
  const target = CONSTRUCTORS.has(word) ? nextOf(first) : null;
  return target ? constructed(word, target, doc) : undefined;
}

/** The first meaningful token after an operand ending at `end` (skipping an attached `[ ... ]`). */
export function afterOperand(end: SyntaxNode): SyntaxNode | null {
  const next = end.nextSibling;
  return next?.name === 'BracketGroup' && next.from === end.to ? nextOf(next) : nextOf(end);
}

/**
 * The end of the operand at `first` (`get( )` with its call, `lt[ 1 ]` before its brackets) if
 * `ends` accepts the token after it.
 */
function aloneOperand(first: SyntaxNode, ends: EndCheck = endsStatement): SyntaxNode | null {
  if (!CHAIN.has(first.name) || SELECTORS.has(first.name)) return null;
  const end = operandEnd(first);
  return ends(afterOperand(end)) ? end : null;
}

/** `CATCH [BEFORE UNWIND] cx INTO DATA(lx)`: a reference to `cx` when one class is caught. */
function caught(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const first = declaration.parent?.firstChild;
  if (first?.name !== 'CATCH' || !isWord(prevOf(declaration), 'into', doc)) return undefined;
  const classes: SyntaxNode[] = [];
  for (let node = nextOf(first); node && !isWord(node, 'into', doc); node = nextOf(node)) {
    if (NAMES.has(node.name)) classes.push(node);
  }
  return classes.length === 1 ? { ref: lowerText(classes[0] as SyntaxNode, doc) } : undefined;
}

/**
 * `LOOP AT tab INTO DATA(x)`, `READ TABLE tab ... ASSIGNING FIELD-SYMBOL(<x>)`: a line of `tab`;
 * `REFERENCE INTO DATA(x)` a reference to one.
 */
function tableLine(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const first = declaration.parent?.firstChild;
  if (
    !first ||
    (first.name !== 'LOOP' && !(isWord(first, 'read', doc) && isWord(nextOf(first), 'table', doc)))
  )
    return undefined;
  for (let node = first.nextSibling; node; node = node.nextSibling) {
    if (!NAMES.has(node.name) && node.name !== 'Self') continue;
    const table = chainText(node, doc, operandEnd(node));
    return referenceInto(declaration, doc) ? { ref: table, refData: true } : { like: table };
  }
  return undefined;
}

/** Whether `REFERENCE INTO` comes before an inline declaration. */
function referenceInto(declaration: SyntaxNode, doc: Text): boolean {
  const into = prevOf(declaration);
  return isWord(into, 'into', doc) && isWord(into && prevOf(into), 'reference', doc);
}

/** `WHEN TYPE cx INTO DATA(lx)`: a reference to `cx`. */
function whenTyped(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const first = declaration.parent?.firstChild;
  if (first?.name !== 'WHEN' || !isWord(prevOf(declaration), 'into', doc)) return undefined;
  const typeKw = nextOf(first);
  const cls = typeKw && isWord(typeKw, 'type', doc) ? nextOf(typeKw) : null;
  return cls && NAMES.has(cls.name) ? { ref: lowerText(cls, doc) } : undefined;
}

/** `ASSIGN src TO FIELD-SYMBOL(<fs>) [CASTING TYPE t]`: cast type, or like `src`. */
function assignedTo(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const first = declaration.parent?.firstChild ?? null;
  const to = prevOf(declaration);
  if (!isWord(first, 'assign', doc) || !isWord(to, 'to', doc)) return undefined;
  const casting = nextOf(declaration);
  if (isWord(casting, 'casting', doc)) return typeClause(casting!, doc);
  const src = nextOf(first!);
  if (!startsChain(src)) return undefined;
  const end = operandEnd(src);
  return afterOperand(end)?.from === to!.from ? { like: chainText(src, doc, end) } : undefined;
}

/** Whether `SELECT ... INTO [TABLE] @DATA(x)` receives a row or table of a single `FROM` table. */
function selectIntoMarker(declaration: SyntaxNode, doc: Text): SyntaxNode | null {
  const host = declaration.parent?.name === 'HostExpression' ? declaration.parent : declaration;
  const prev = prevOf(host);
  if (isWord(prev, 'into', doc)) return prev;
  if (!isWord(prev, 'table', doc)) return null;
  const before = prev && prevOf(prev);
  return isWord(before, 'into', doc) || isWord(before, 'appending', doc) ? before : null;
}

const WILDCARD_BEFORE = new Set(['select', 'single', 'distinct', 'fields']);
const WILDCARD_AFTER = new Set([
  'from',
  'into',
  'appending',
  'where',
  'group',
  'order',
  'having',
  'up',
  'package',
  'for',
  'connection',
  'bypassing',
  'client',
]);

const isWildcardBefore = (prev: SyntaxNode | null, doc: Text): boolean =>
  prev?.name === 'SELECT' ||
  (prev?.name === 'Keyword' && WILDCARD_BEFORE.has(lowerText(prev, doc)));

/** Whether `*` at `node` is a `SELECT *` / `FIELDS *` wildcard rather than multiplication. */
function isSelectWildcard(node: SyntaxNode, doc: Text): boolean {
  if (node.name !== 'Operator' || doc.sliceString(node.from, node.to) !== '*') return false;
  if (!isWildcardBefore(prevOf(node), doc)) return false;
  const next = nextOf(node);
  return (
    !next ||
    next.name === '.' ||
    (next.name === 'Keyword' && WILDCARD_AFTER.has(lowerText(next, doc)))
  );
}

/** The single database table of `SELECT * FROM tab`, or null if joined/dynamic/non-star. */
function singleSelectStarTable(first: SyntaxNode, doc: Text): string | null {
  let star = false;
  let table: string | null = null;
  for (let n = nextOf(first); n; n = nextOf(n)) {
    if (isSelectWildcard(n, doc)) {
      star = true;
    } else if (isWord(n, 'join', doc)) {
      return null;
    } else if (isWord(n, 'from', doc)) {
      const candidate = nextOf(n);
      if (table !== null || !candidate || !NAMES.has(candidate.name)) return null;
      table = lowerText(candidate, doc);
    }
  }
  return star ? table : null;
}

/** `SELECT * FROM tab INTO [TABLE] @DATA(x)`: row type of `tab` when there is a single source. */
function selectedTable(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const first = statementAround(declaration)?.firstChild ?? null;
  if (!first || (first.name !== 'SELECT' && !isWord(first, 'select', doc))) return undefined;
  if (!selectIntoMarker(declaration, doc)) return undefined;
  const table = singleSelectStarTable(first, doc);
  return table ? { type: table, externalType: true } : undefined;
}

/** The typing of an inline declaration, from its constructor expression, table, CATCH, WHEN TYPE, ASSIGN or SELECT. */
function inlineTyping(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const operator = nextOf(declaration);
  if (operator?.name === 'Operator' && doc.sliceString(operator.from, operator.to) === '=')
    return assigned(operator, doc);
  return (
    tableLine(declaration, doc) ??
    caught(declaration, doc) ??
    whenTyped(declaration, doc) ??
    assignedTo(declaration, doc) ??
    selectedTable(declaration, doc)
  );
}

/** The statement a declared name belongs to (through `VALUE( )` and BEGIN OF ... END OF). */
function statementOf(node: SyntaxNode): SyntaxNode | null {
  let n = node.parent;
  while (n && n.name !== 'Statement')
    n = n.name === 'ParenGroup' || n.name === 'StructBlock' ? n.parent : null;
  return n;
}

/**
 * Where the item of a declaring statement that declares `node` ends, at its `,` or `.`: `DATA x
 * LIKE x` reads another x, `DATA: a TYPE i, b LIKE a` the a before. A structure's item is all of
 * BEGIN OF ... END OF: its components read a farther name of its own.
 */
function itemEnd(node: SyntaxNode, doc: Text): number | undefined {
  const around = statementOf(node);
  if (!around) return undefined;
  let end = nextOf(structName(node, doc) ? (node.parent as SyntaxNode) : node);
  while (end && end.name !== ',' && end.name !== '.') end = nextOf(end);
  return end ? end.from : around.to;
}

/** The statement or block header a node is in. */
function statementAround(node: SyntaxNode): SyntaxNode | null {
  let n = node.parent;
  while (n && n.name !== 'Statement' && n.name !== 'BlockHeader') n = n.parent;
  return n;
}

/** The namespace of the name a block header declares (`f` of `FORM f`), if `node` is one. */
export function headerNamespace(node: SyntaxNode): Namespace | undefined {
  if (node.parent?.name !== 'BlockHeader') return undefined;
  return HEADERS.get(prevOf(node)?.name ?? '')?.[1];
}

/** The namespace a declared name is in: by its block header (`FORM f`) or its statement. */
const namespaceOf = (node: SyntaxNode, keyword: string): Namespace =>
  headerNamespace(node) ?? (keyword === 'types' ? 'type' : 'data');

/**
 * Records that a scope declares `key` at `at` in a namespace, `deferred` for a class's forward
 * declaration (`CLASS c DEFINITION DEFERRED`): the first declaration counts, but a class's
 * definition over its forward declaration.
 */
function declare(scope: Scope, key: string, at: number, where: Namespace | 'deferred') {
  const early = where === 'deferred';
  const namespace = early ? 'class' : where;
  const declared = scope.declared[namespace];
  const { forward } = scope;
  if (declared.has(key) && !(namespace === 'class' && forward.has(key) && !early)) return;
  declared.set(key, at);
  if (early) forward.add(key);
  else if (namespace === 'class') forward.delete(key);
}

/** The section a class member is declared in. */
function visibilityOf(node: SyntaxNode, doc: Text): Visibility {
  for (let n = node.parent; n && !DEFINITIONS.has(n.name); n = n.parent) {
    const word = n.name === 'SectionBlock' ? n.firstChild?.firstChild : null;
    if (word) return lowerText(word, doc) as Visibility;
  }
  return 'public';
}

/** An empty scope. */
export const emptyScope = (): Scope => ({
  names: new Map(),
  methods: new Map(),
  declared: { data: new Map(), type: new Map(), class: new Map(), procedure: new Map() },
  visible: new Map(),
  forward: new Set(),
  declaring: new Set(),
  data: new Map(),
  types: new Map(),
  bases: new Map(),
  classes: new Map(),
  members: [],
  membersByName: new Map(),
  interfaces: [],
  aliases: new Map(),
  parameters: new Map(),
});

/** Keeps the first typing recorded for `key` in `map`. */
function setFirst(map: Map<string, Typing>, key: string, typing: Typing): void {
  if (!map.has(key)) map.set(key, typing);
}

/** Records a name's completion option unless one of the same name is there. Its lower-cased name. */
function addOption(options: Map<string, Completion>, label: string, type: string): string {
  const key = label.toLowerCase();
  if (!options.has(key)) options.set(key, { label, type, boost: 1 });
  return key;
}

/** Records what a walk visits into a scope. */
class Recorder {
  readonly scope: Scope = emptyScope();
  // Open structures by the start of their StructBlock.
  private readonly structs = new Map<number, Typing>();
  // Enumerations by the start of their StructBlock, null for other structures.
  private readonly enums = new Map<number, Enumeration | null>();
  // The method whose METHODS statement is being read, and that statement's start.
  private method: { key: string; statement: number } | null = null;

  private readonly root: SyntaxNode | null;
  private readonly doc: Text;
  // Where positions are counted from: the root's start, or the global part's.
  private readonly base: number;
  // Whether the scope is a class or interface definition: its declarations are members.
  private readonly definition: boolean;

  constructor(root: SyntaxNode | null, doc: Text, base: number) {
    this.root = root;
    this.doc = doc;
    this.base = base;
    this.definition = root !== null && DEFINITIONS.has(root.name);
  }

  readonly visit: Visit = (node, type, keyword) => {
    const inside = this.owns(node);
    const enumeration = node.parent?.name === 'StructBlock' ? this.enumOf(node.parent) : null;
    const named = this.named(node, keyword, enumeration);
    if (!inside) {
      // A class or interface seen from outside: its method names are suggestions only.
      if (named && METHODS.has(keyword)) addOption(this.scope.methods, this.label(node), type);
      return;
    }
    if (named) {
      const value = enumeration && node.from !== enumeration.name.from;
      this.name(node, value ? 'constant' : type, keyword);
    }
    this.declaration(node, type, keyword, enumeration);
  };

  /** Whether a declaration belongs to this scope: not to a class or interface definition in it. */
  private owns(node: SyntaxNode): boolean {
    const owner = definitionOf(node);
    return !owner || owner.from === this.root?.from;
  }

  /**
   * Whether a declared name is a name of the scope: a structure's component is one only after
   * the structure's (`ls-comp`), a parameter only in its method; INTERFACES and INCLUDE name what
   * is declared elsewhere.
   */
  private named(node: SyntaxNode, keyword: string, enumeration: Enumeration | null): boolean {
    if (SECTIONS.has(keyword) || keyword === 'interfaces' || keyword === INCLUDE) return false;
    if (!enumeration) return !isComponent(node, this.doc);
    // An enumeration's values are names, unless they are components of its STRUCTURE.
    const { name, structure } = enumeration;
    return !structure || node.from === name.from || node.from === structure.from;
  }

  /** Records what a declaration in this scope declares. */
  private declaration(
    node: SyntaxNode,
    type: string,
    keyword: string,
    enumeration: Enumeration | null,
  ) {
    if (keyword === INCLUDE) return this.include(node);
    if (keyword !== 'interfaces' && !FORWARD.has(keyword) && !this.ownName(node))
      this.scope.declaring.add(node.from - this.base);
    if (enumeration) this.enumPart(node, enumeration);
    else this.record(node, type, keyword);
  }

  /** Records a declared name in its namespace. */
  private name(node: SyntaxNode, type: string, keyword: string): void {
    const label = this.label(node);
    const key = addOption(this.scope.names, label, type);
    if (this.ownName(node)) return;
    const where = FORWARD.has(keyword) ? 'deferred' : namespaceOf(node, keyword);
    const at = node.from - this.base;
    declare(this.scope, key, at, where);
    // `DATA(x) = x + 1` reads another x; `LOOP AT t INTO DATA(x)` gives x to the loop's body.
    const inline = node.parent?.name === 'InlineDeclaration';
    const end = inline ? statementAround(node)?.to : itemEnd(node, this.doc);
    if (end !== undefined) this.scope.visible.set(at, end - this.base);
  }

  /** Whether `node` names the block that is this scope (`FORM f`, `CLASS c`): no name in it. */
  private ownName(node: SyntaxNode): boolean {
    const head = node.parent;
    if (!this.root || head?.name !== 'BlockHeader' || head.parent?.from !== this.root.from)
      return false;
    return HEADERS.has(prevOf(node)?.name ?? '');
  }

  /** The enumeration the StructBlock `block` declares, if any. */
  private enumOf(block: SyntaxNode): Enumeration | null {
    let found = this.enums.get(block.from);
    if (found === undefined) this.enums.set(block.from, (found = enumOf(block, this.doc)));
    return found;
  }

  /** Records the typing of a name of this scope, and what it declares of a class. */
  private record(node: SyntaxNode, type: string, keyword: string): void {
    // A parameter belongs to its method: another method may type the same name otherwise.
    if (SECTIONS.has(keyword)) {
      const method = this.methodOf(node);
      if (method) this.parameter(node, method, keyword);
      return;
    }
    const label = this.label(node);
    const parent = node.parent?.name;
    if (parent === 'StructBlock') this.structPart(node, label, keyword);
    else this.typing(node, label, keyword);
    if (parent === 'BlockHeader') this.header(node, label, type);
    // A component belongs to its structure, not to the class.
    else if (this.definition && !isComponent(node, this.doc)) this.member(node, label, keyword);
  }

  /** Records the typing of a name outside BEGIN OF ... END OF. */
  private typing(node: SyntaxNode, label: string, keyword: string): void {
    const parent = node.parent;
    let typing: Typing | undefined;
    if (parent?.name === 'InlineDeclaration') typing = inlineTyping(parent, this.doc);
    else if (RANGES.has(keyword)) typing = rangeFor(node, this.doc);
    else typing = typeClause(node, this.doc);
    if (typing)
      setFirst(
        keyword === 'types' ? this.scope.types : this.scope.data,
        label.toLowerCase(),
        typing,
      );
  }

  /**
   * Records a structure name or component: `BEGIN OF s, comp TYPE t, ...`, also over statements
   * (`DATA BEGIN OF s.` `DATA comp TYPE t.` ...): the StructBlock spans BEGIN OF to END OF.
   */
  private structPart(node: SyntaxNode, label: string, keyword: string) {
    const block = node.parent as SyntaxNode;
    const own = structName(node, this.doc);
    const at = node.from - this.base;
    const typing: Typing = own
      ? { components: new Map(), label, at }
      : { ...typeClause(node, this.doc), label, at };
    if (own) this.structs.set(block.from, typing);
    // A component, or a structure inside another: part of the enclosing structure.
    const outer = own ? block.parent : block;
    const key = label.toLowerCase();
    if (outer?.name === 'StructBlock') this.structs.get(outer.from)?.components?.set(key, typing);
    else setFirst(keyword === 'types' ? this.scope.types : this.scope.data, key, typing);
  }

  /**
   * Records `INCLUDE TYPE t` / `INCLUDE STRUCTURE s` at `node` (the `t`) in an open structure,
   * with `AS name` a component for the whole and `RENAMING WITH SUFFIX x`.
   */
  private include(node: SyntaxNode): void {
    const struct = this.structs.get((node.parent as SyntaxNode).from);
    if (!struct?.components) return;
    const how = prevOf(node);
    const target = chainText(node, this.doc);
    const typing: Typing = isWord(how, 'structure', this.doc) ? { like: target } : { type: target };
    const [as] = namesAfter(node, 'as', this.doc);
    const [suffix] = namesAfter(node, 'suffix', this.doc);
    const index = struct.components.size;
    (struct.includes ??= []).push({ typing, suffix: suffix ? this.label(suffix) : '', index });
    if (!as) return;
    const label = this.label(as);
    struct.components.set(label.toLowerCase(), { ...typing, label, at: as.from - this.base });
    this.scope.declaring.add(as.from - this.base);
  }

  /** Records a name of `BEGIN OF ENUM e [STRUCTURE s]`: the type, the structure or a value. */
  private enumPart(node: SyntaxNode, enumeration: Enumeration): void {
    const label = this.label(node);
    const key = label.toLowerCase();
    const at = node.from - this.base;
    const block = node.parent as SyntaxNode;
    if (node.from === enumeration.name.from) {
      setFirst(this.scope.types, key, { label, at });
      if (this.definition) this.member(node, label, 'types');
      return;
    }
    const own = node.from === enumeration.structure?.from;
    const typing: Typing = own
      ? { components: new Map(), label, at }
      : { type: lowerText(enumeration.name, this.doc), label, at };
    if (own) this.structs.set(block.from, typing);
    const struct = own ? undefined : this.structs.get(block.from);
    if (struct) {
      struct.components?.set(key, typing);
      return;
    }
    setFirst(this.scope.data, key, typing);
    if (this.definition) this.member(node, label, 'constants');
  }

  /** Records a class or interface definition from its header. */
  private header(node: SyntaxNode, label: string, type: string): void {
    const block = node.parent?.parent;
    if (type !== 'class' && type !== 'interface') return;
    if (!block) return;
    const [parent] = namesAfter(node, 'from', this.doc);
    const key = label.toLowerCase();
    if (!this.scope.classes.has(key)) {
      this.scope.classes.set(key, {
        label,
        from: block.from - this.base,
        parent: parent ? lowerText(parent, this.doc) : undefined,
        friends: namesAfter(node, 'friends', this.doc).map((n) => lowerText(n, this.doc)),
      });
    }
  }

  /** Records a member, an implemented interface or a method parameter of the class scope. */
  private member(node: SyntaxNode, label: string, keyword: string): void {
    const kind = MEMBERS.get(keyword);
    const visibility = visibilityOf(node, this.doc);
    if (kind) {
      const option = { label, type: kind[0], boost: 1 };
      const at = node.from - this.base;
      const member: Member = { option, isStatic: kind[1], visibility, at };
      this.scope.members.push(member);
      const key = label.toLowerCase();
      if (!this.scope.membersByName.has(key)) this.scope.membersByName.set(key, member);
    }
    if (keyword === 'interfaces')
      this.scope.interfaces.push({ name: label.toLowerCase(), visibility });
    const [target] = keyword === 'aliases' ? namesAfter(node, 'for', this.doc) : [];
    if (target) this.scope.aliases.set(label.toLowerCase(), chainText(target, this.doc));
    if (SIGNATURES.has(keyword))
      this.method = { key: label.toLowerCase(), statement: statementOf(node)?.from ?? -1 };
  }

  /** The parameters of the method whose METHODS statement declares `node`, if any. */
  private methodOf(node: SyntaxNode): MethodParameters | null {
    if (!this.method || this.method.statement !== (statementOf(node)?.from ?? -1)) return null;
    let parameters = this.scope.parameters.get(this.method.key);
    if (!parameters) {
      parameters = { options: [], data: new Map(), declared: new Map() };
      this.scope.parameters.set(this.method.key, parameters);
    }
    return parameters;
  }

  /** Records a method's parameter: `IMPORTING p TYPE REF TO c`, `RETURNING VALUE(r) TYPE t`. */
  private parameter(node: SyntaxNode, method: MethodParameters, section: string): void {
    const label = this.label(node);
    const key = label.toLowerCase();
    method.options.push({ label, type: 'variable', boost: 1 });
    if (!method.declared.has(key)) method.declared.set(key, node.from - this.base);
    if (section === 'returning') method.returning = key;
    const typing = typeClause(node, this.doc);
    if (typing) method.data.set(key, typing);
  }

  /** A node's text. */
  private label(node: SyntaxNode): string {
    return this.doc.sliceString(node.from, node.to);
  }
}

// Scopes per syntax tree, by the start of their root node (-1: the global scope).
const scopesByTree = new WeakMap<Tree, Map<number, Scope>>();
// The scopes of blocks, and what top-level nodes give the global scope, by the node's own tree:
// an incremental parse keeps the trees of the blocks an edit does not touch, with the same text.
// Their positions are relative to the node, so a block an edit moves keeps them too.
const scopesByBlock = new WeakMap<Tree, Scope>();
const globalsByBlock = new WeakMap<Tree, Scope>();

/** The declarations under `node`, as scopeOf gives them, kept by its tree if it has its own. */
function blockScope(cache: WeakMap<Tree, Scope>, node: SyntaxNode, local: boolean, doc: Text) {
  // Nodes in a leaf buffer have no tree of their own: small ones, read again each time.
  const own = node.tree;
  const kept = own && cache.get(own);
  // Stryker disable next-line ConditionalExpression: a cache, reading again gives the same.
  if (kept) return kept;
  const recorder = new Recorder(local ? node : null, doc, node.from);
  walk(node, local, doc, recorder.visit);
  // Stryker disable next-line all: a cache, see above.
  if (own) cache.set(own, recorder.scope);
  return recorder.scope;
}

/**
 * What the top-level node `node` gives the global scope, with the names it declares outside
 * procedures and definitions in `declaring`.
 */
export const globalPart = (node: SyntaxNode, doc: Text): Scope =>
  blockScope(globalsByBlock, node, false, doc);

/** Adds a part's declared names to the global scope. */
function mergeDeclared(scope: Scope, part: Scope, from: number): void {
  for (const namespace of NAMESPACES) {
    for (const [key, at] of part.declared[namespace]) {
      const deferred = namespace === 'class' && part.forward.has(key);
      declare(scope, key, from + at, deferred ? 'deferred' : namespace);
    }
  }
}

/** Adds typings to the global scope's, the first of a name kept, with where they count from. */
function mergeTypings(
  scope: Scope,
  into: Map<string, Typing>,
  part: Map<string, Typing>,
  from: number,
) {
  for (const [key, typing] of part) {
    if (into.has(key)) continue;
    into.set(key, typing);
    scope.bases.set(typing, from);
  }
}

/** Adds class definitions to the global scope, keeping the first definition of each name. */
function mergeClasses(scope: Scope, part: Scope, from: number): void {
  for (const [key, info] of part.classes) {
    if (!scope.classes.has(key)) scope.classes.set(key, { ...info, from: from + info.from });
  }
}

/** The global scope: the parts of the top-level nodes, in document order. */
function globalScope(tree: Tree, doc: Text): Scope {
  const recorder = new Recorder(null, doc, 0);
  const { scope } = recorder;
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    if (node.name === 'LineComment' || node.name === 'Pragma') continue;
    if (node.tree === null) {
      walk(node, false, doc, recorder.visit);
      continue;
    }
    const part = globalPart(node, doc);
    for (const [key, option] of part.names) if (!scope.names.has(key)) scope.names.set(key, option);
    for (const [key, option] of part.methods)
      if (!scope.methods.has(key)) scope.methods.set(key, option);
    mergeDeclared(scope, part, node.from);
    mergeTypings(scope, scope.data, part.data, node.from);
    mergeTypings(scope, scope.types, part.types, node.from);
    mergeClasses(scope, part, node.from);
  }
  scope.declaring.clear();
  scope.visible.clear();
  return scope;
}

/**
 * The declarations under `root` (a procedure body or a class or interface definition), or the
 * global ones: those outside procedures, with only the method names of classes and interfaces.
 * Computed once per syntax tree and root, and kept with the trees of blocks an edit leaves.
 */
export function scopeOf(tree: Tree, root: SyntaxNode | null, doc: Text): Scope {
  let cache = scopesByTree.get(tree);
  if (!cache) scopesByTree.set(tree, (cache = new Map()));
  const key = root?.from ?? -1;
  const cached = cache.get(key);
  // Stryker disable next-line ConditionalExpression: a cache, computing again gives the same.
  if (cached) return cached;
  const scope = root ? blockScope(scopesByBlock, root, true, doc) : globalScope(tree, doc);
  // Stryker disable next-line all: a cache, see above.
  cache.set(key, scope);
  return scope;
}

/** Whether the scope of `root` is kept for `tree`: tests read what a lookup computed with it. */
export const scopeKept = (tree: Tree, root: SyntaxNode): boolean =>
  scopesByTree.get(tree)?.has(root.from) === true;

/** Where a name is looked up: the scopes around a position and the class it is in. */
export interface Place {
  tree: Tree;
  doc: Text;
  global: Scope;
  /** The enclosing procedure body's scope, and where that body starts. */
  local?: Scope | undefined;
  localFrom?: number | undefined;
  /** The enclosing method's name, lower-cased (`zif~m` for an interface method). */
  method?: string | undefined;
  /** The enclosing class or interface. */
  owner?: ClassInfo | undefined;
  /** Where names are looked up from: a procedure's own names count from their declaration on. */
  pos?: number | undefined;
}

/**
 * Where the procedure around the place declares `key` in `namespace`, if code at the place sees
 * that declaration: ABAP reads a procedure from the top, so its own name is known from its
 * declaration on (visibleFrom), and before it a farther one of the same name counts.
 */
export function localDeclared(place: Place, key: string, namespace: Namespace): number | undefined {
  const { local } = place;
  const at = local?.declared[namespace].get(key);
  if (local === undefined || at === undefined) return undefined;
  const base = place.localFrom ?? 0;
  return place.pos === undefined || base + visibleFrom(local, at) < place.pos
    ? base + at
    : undefined;
}

/**
 * Where code starts to see the name a procedure's scope declares at `at`, relative to the
 * procedure: after its statement or item (`visible`), a block header's from its start.
 */
export const visibleFrom = (scope: Scope, at: number): number => scope.visible.get(at) ?? at;

/**
 * Whether code at the place sees the procedure's own name `key` (lower case) in any namespace;
 * also the procedure's name itself, which it declares outside.
 */
export function seesLocal(place: Place, key: string): boolean {
  let declared = false;
  for (const namespace of NAMESPACES) {
    if (localDeclared(place, key, namespace) !== undefined) return true;
    declared ||= place.local?.declared[namespace].has(key) === true;
  }
  return !declared;
}

/**
 * The name after a block's opening keyword as written, '' if none: `METHOD zif~m` gives `zif~m`.
 * The outline shows it; lookups lower-case it.
 */
export function blockName(block: SyntaxNode, doc: Text): string {
  const name = headerName(block.firstChild);
  if (!name) return '';
  const selector = nextOf(name);
  const end = selector?.name === 'InterfaceSelector' ? (nextOf(selector) ?? selector) : name;
  return doc.sliceString(name.from, end.to);
}

/** The scopes and class around `pos`. */
export function placeAt(tree: Tree, pos: number, doc: Text): Place {
  const place: Place = { tree, doc, global: scopeOf(tree, null, doc), pos };
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    const inside = node.from < pos && pos <= node.to;
    if (inside && PROCEDURES.has(node.name) && !place.local) {
      place.local = scopeOf(tree, node, doc);
      place.localFrom = node.from;
      if (node.name === 'MethodBlock') place.method = blockName(node, doc).toLowerCase();
    }
    if (inside && DEFINITIONS.has(node.name)) {
      place.owner = place.global.classes.get(blockName(node, doc).toLowerCase());
      return place;
    }
  }
  return place;
}

/** A class with the classes it inherits from, as far as the document defines them. */
export function lineage(place: Place, key: string | undefined): ClassInfo[] {
  const chain: ClassInfo[] = [];
  const seen = new Set<ClassInfo>();
  for (let info = key ? place.global.classes.get(key) : undefined; info;) {
    if (seen.has(info)) break;
    seen.add(info);
    chain.push(info);
    info = info.parent ? place.global.classes.get(info.parent) : undefined;
  }
  return chain;
}

/** The block of a class or interface definition, from its start. */
function definitionAt(tree: Tree, from: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = tree.resolve(from, 1); node; node = node.parent) {
    if (node.from === from && DEFINITIONS.has(node.name)) return node;
  }
  return null;
}

/** The scope of a class or interface definition. */
export function classScope(place: Place, info: ClassInfo): Scope {
  const kept = scopesByTree.get(place.tree)?.get(info.from);
  if (kept) return kept;
  // The global scope of the same tree recorded the class there; an info from another tree finds none.
  const block = definitionAt(place.tree, info.from);
  return block ? scopeOf(place.tree, block, place.doc) : emptyScope();
}

/** A method as the class or interface that declares it gives it. */
export interface MethodAt {
  parameters: MethodParameters;
  /** The declaring class or interface. */
  info: ClassInfo;
}

/**
 * The method around the place, as the class or interface that declares it gives it (`METHOD zif~m`
 * reads `zif`'s `m`, an inherited one the superclass's): its parameters and where the block is.
 */
export function methodAt(place: Place): MethodAt | null {
  const name = methodName(place);
  return name && methodIn(place, ...name);
}

/**
 * The method around the place: the class or interface that declares it and its name, lower case
 * (`METHOD zif~m` gives `zif` and `m`, `METHOD m` the class around it and `m`).
 */
export function methodName(place: Place): [string | undefined, string] | null {
  const { method } = place;
  if (method === undefined) return null;
  const [owner, name] = method.split('~');
  return name === undefined ? [place.owner?.label.toLowerCase(), method] : [owner, name];
}

/**
 * The method `method` of the class or interface `owner` or of those it inherits from, as the one
 * that declares it gives it; through an alias (`ALIASES a FOR lif~m`) the interface's method.
 */
export function methodIn(place: Place, owner: string | undefined, method: string): MethodAt | null {
  const visited = new Set<string>();
  let currentOwner = owner;
  let currentMethod = method;
  for (;;) {
    const key = `${currentOwner ?? ''}~${currentMethod}`;
    if (visited.has(key)) return null;
    visited.add(key);
    let nextTarget: string[] | undefined;
    for (const info of lineage(place, currentOwner)) {
      const scope = classScope(place, info);
      const parameters = scope.parameters.get(currentMethod);
      if (parameters) return { parameters, info };
      const alias = scope.aliases.get(currentMethod);
      if (alias !== undefined) {
        nextTarget = alias.split('~');
        break;
      }
    }
    if (!nextTarget || nextTarget.length < 2) return null;
    currentOwner = nextTarget.at(-2);
    currentMethod = nextTarget.at(-1)!;
  }
}
