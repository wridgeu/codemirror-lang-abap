// What a document declares, read from the syntax tree: the names of a scope (the global one, a
// procedure body, a class or interface definition) with their completion types and declaring
// nodes, what their declarations say of their types, and the classes, their members and method
// parameters. Completion, occurrence highlighting and hover all read names through it.
import type { Completion } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { EditorState, Text } from '@codemirror/state';
import type { SyntaxNode, Tree, TreeCursor } from '@lezer/common';

import { meaningful, nextOf, prevOf } from './siblings.ts';

/** What a declaration says of a name's type, as far as the document tells. Names lower-cased. */
export interface Typing {
  /** The name as declared, for a structure component. */
  label?: string;
  /** `TYPE REF TO name`, `NEW name( )`, `CAST name( )`: a class or interface. */
  ref?: string;
  /** `TYPE name`, `TYPE TABLE OF name`, `VALUE name( )`: a table type stands for its line. */
  type?: string;
  /** `LIKE name`, `LIKE LINE OF name`, `LOOP AT name INTO DATA(x)`: typed as a data object. */
  like?: string;
  /** BEGIN OF ... END OF: the components, by lower-cased name. */
  components?: Map<string, Typing>;
}

/** A class or interface member, as completion offers it after `->` or `=>`. */
export interface Member {
  option: Completion;
  /** CLASS-DATA, CLASS-METHODS, CONSTANTS, TYPES, CLASS-EVENTS: reachable with `=>`. */
  isStatic: boolean;
}

/** The parameters of a method, as its METHODS declaration gives them. */
export interface MethodParameters {
  options: Completion[];
  /** Typings by lower-cased name. */
  data: Map<string, Typing>;
  /** The start of each parameter's name, relative to the class or interface block. */
  declared: Map<string, number>;
}

/** A class or interface definition. */
export interface ClassInfo {
  label: string;
  /** The start of the ClassBlock or InterfaceBlock, whose scope holds the members. */
  from: number;
  /** INHERITING FROM, lower-cased. */
  parent?: string | undefined;
}

/** The declarations of a scope. */
export interface Scope {
  /** Declared names with their completion types. */
  names: Map<string, string>;
  /**
   * The start of the first declaring name of each name, by lower-cased name (a procedure's own
   * name aside), relative to the scope's root node: scopes are kept with a block's tree, which an
   * edit before the block moves.
   */
  declared: Map<string, number>;
  /** Typings of data: variables, parameters, attributes, field symbols. */
  data: Map<string, Typing>;
  /** Typings of TYPES. */
  types: Map<string, Typing>;
  /** Global scope: the class and interface definitions, by lower-cased name. */
  classes: Map<string, ClassInfo>;
  /** Class scope: the members. */
  members: Member[];
  /** Class scope: the interfaces it implements (INTERFACES), lower-cased. */
  interfaces: string[];
  /** Class scope: parameters by lower-cased method name, of methods that have any. */
  parameters: Map<string, MethodParameters>;
}

// Names declared in these bodies are local: they are offered only inside the same body.
export const PROCEDURES = new Set(['MethodBlock', 'FormBlock', 'FunctionBlock', 'ModuleBlock']);
const DEFINITIONS = new Set(['ClassBlock', 'InterfaceBlock']);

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
// Blocks whose header declares a name, by the header's first node, with its completion type.
const HEADERS = new Map([
  ['CLASS', 'class'],
  ['INTERFACE', 'interface'],
  ['METHOD', 'method'],
  ['FORM', 'function'],
  ['FUNCTION', 'function'],
  ['MODULE', 'function'],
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
  // shortcut: an alias may stand for an attribute or event too; read its target if that matters.
  ['aliases', ['method', false]],
]);
const METHODS = new Set(['methods', 'class-methods']);
// Nodes that hold a name (`PARAMETERS p(10)` reads `p` as a TypeName).
const NAMES = new Set(['Identifier', 'TypeName', 'FieldSymbol']);
// FORM parameters follow these keywords, a name or `VALUE( )`.
const FORM_PARAMETER_AFTER = new Set(['using', 'changing', 'tables']);
// Constructor operators whose type is a class (the others name a data type).
const REF_OPERATORS = new Set(['new', 'cast']);
// Following `like` or `type` through more steps than this means a cycle (`TYPES a TYPE a`).
const MAX_STEPS = 8;

/** A declared name: its node, completion type and the declaring statement's keyword ('' else). */
type Visit = (node: SyntaxNode, type: string, keyword: string) => void;

/** A node's text, lower-cased. */
const lowerText = (node: SyntaxNode, doc: Text): string =>
  doc.sliceString(node.from, node.to).toLowerCase();

/** Whether TYPE or LIKE follows the name: `name TYPE i`, a declared name. */
function typed(node: SyntaxNode, doc: Text): boolean {
  const next = nextOf(node);
  if (next?.name !== 'Keyword') return false;
  const text = lowerText(next, doc);
  return text === 'type' || text === 'like';
}

/** The nodes from `node` on, with the nodes inside BEGIN OF ... END OF in their place. */
function flat(node: SyntaxNode | null, out: SyntaxNode[] = []): SyntaxNode[] {
  for (node = meaningful(node); node; node = nextOf(node)) {
    if (node.name === 'StructBlock') flat(node.firstChild, out);
    else out.push(node);
  }
  return out;
}

/**
 * Whether a name after `prev` (and `before` it) starts a declaration: `DATA: a, BEGIN OF b`, and
 * `DATA c` after the period of `DATA BEGIN OF s.`, which goes on to its `DATA END OF s.`.
 */
function heads(prev: SyntaxNode, before: SyntaxNode | null, keyword: SyntaxNode): boolean {
  if (prev.name === ',' || prev.name === ':' || prev === keyword) return true;
  return prev.name === 'Keyword' && (before?.name === 'BEGIN' || before?.name === '.');
}

/** Whether a name is that of its structure: `BEGIN OF name`. */
function structName(node: SyntaxNode): boolean {
  const of = prevOf(node);
  return of?.name === 'Keyword' && (of && prevOf(of))?.name === 'BEGIN';
}

/** Whether a name is a component of a structure, between its BEGIN OF and END OF (one inside too). */
function isComponent(node: SyntaxNode): boolean {
  const block = node.parent;
  return (structName(node) ? block?.parent : block)?.name === 'StructBlock';
}

/** The parameter in `VALUE(name)` / `REFERENCE(name)`, after the keyword `prev`. */
const parenthesized = (node: SyntaxNode, prev: SyntaxNode): SyntaxNode | null =>
  node.name === 'ParenGroup' && prev.name === 'Keyword' ? node.getChild('Identifier') : null;

/** Visits a parameter: `IMPORTING p TYPE i`, `RETURNING VALUE(r) TYPE i`. */
function visitParameter(node: SyntaxNode, prev: SyntaxNode, doc: Text, visit: Visit): void {
  const value = parenthesized(node, prev);
  if (value) visit(value, 'variable', '');
  else if (node.name === 'Identifier' && typed(node, doc)) visit(node, 'variable', '');
}

/**
 * The names a declaring statement declares: the first name of each chained part (`DATA: a, b`,
 * `BEGIN OF s`, `DATA x(10)`), and parameters (`IMPORTING p TYPE i`, `RETURNING VALUE(r)`). Not
 * the types after TYPE.
 */
function declarations(keyword: SyntaxNode, type: string, doc: Text, visit: Visit): void {
  const declaring = lowerText(keyword, doc);
  const nodes = [keyword, ...flat(keyword.nextSibling)];
  for (const [i, node] of nodes.entries()) {
    const prev = nodes[i - 1];
    if (!prev) continue;
    if (NAMES.has(node.name) && heads(prev, nodes[i - 2] ?? null, keyword)) {
      visit(node, type, declaring);
    } else {
      visitParameter(node, prev, doc, visit);
    }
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
  for (let node = nextOf(name), prev = name; node; prev = node, node = nextOf(node)) {
    if (node.name === 'Keyword' && lowerText(node, doc) === 'raising') return;
    const value = parenthesized(node, prev);
    const after = prev.name === 'Keyword' ? FORM_PARAMETER_AFTER.has(lowerText(prev, doc)) : true;
    if (value) visit(value, 'variable', '');
    else if (node.name === 'Identifier' && after) visit(node, 'variable', '');
  }
}

/**
 * Visits the name a block header declares (CLASS, INTERFACE, METHOD, FORM, FUNCTION, MODULE), and
 * with `parameters` those of a FORM. Whether to look inside it (other headers: inline declarations).
 */
function header(node: SyntaxNode, doc: Text, visit: Visit, parameters: boolean): boolean {
  const first = node.firstChild;
  const type = first && HEADERS.get(first.name);
  if (!type) return true;
  const name = nextOf(first);
  // `METHOD zif~m` implements an interface method: no name of its own.
  if (!name || !NAMES.has(name.name) || nextOf(name)?.name === 'InterfaceSelector') return false;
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
  let prev = keyword;
  for (let node = nextOf(keyword); node; node = nextOf(node)) {
    if (NAMES.has(node.name) && heads(prev, null, keyword)) {
      visit(node, 'method', text.toLowerCase());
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

/** The first name after `start`'s next keyword `word` among its siblings: `INHERITING FROM name`. */
function nameAfter(start: SyntaxNode, word: string, doc: Text): SyntaxNode | null {
  for (let node = nextOf(start); node; node = nextOf(node)) {
    if (node.name === 'Keyword' && lowerText(node, doc) === word) {
      const next = nextOf(node);
      return next && NAMES.has(next.name) ? next : null;
    }
  }
  return null;
}

/** The node after a name, past `(10)` (`name(10) TYPE c`) and out of `VALUE(name)`. */
function afterName(node: SyntaxNode): SyntaxNode | null {
  const next = nextOf(node.parent?.name === 'ParenGroup' ? node.parent : node);
  return next?.name === 'ParenGroup' ? nextOf(next) : next;
}

/** The type named after `TYPE` / `LIKE` (`keyword`): `REF TO c`, `TABLE OF t`, `LINE OF x`. */
function typeTarget(keyword: SyntaxNode, how: string, doc: Text): Typing | undefined {
  let ref = false;
  let next = nextOf(keyword);
  for (; next?.name === 'Keyword'; next = nextOf(next)) ref ||= lowerText(next, doc) === 'ref';
  if (!next || !NAMES.has(next.name)) return undefined;
  const target = lowerText(next, doc);
  if (ref) return { ref: target };
  return how === 'like' ? { like: target } : { type: target };
}

/** What follows TYPE or LIKE after a name: `TYPE REF TO c`, `TYPE TABLE OF t`, `LIKE LINE OF x`. */
function typeClause(node: SyntaxNode, doc: Text): Typing | undefined {
  const next = afterName(node);
  const how = next?.name === 'Keyword' ? lowerText(next, doc) : '';
  return next && (how === 'type' || how === 'like') ? typeTarget(next, how, doc) : undefined;
}

/** `= NEW c( )` / `= CAST c( )` (a reference to `c`), `= VALUE t( )`, `= CONV t( )` (type `t`). */
function constructed(operator: SyntaxNode, doc: Text): Typing | undefined {
  const keyword = nextOf(operator);
  const target = keyword && nextOf(keyword);
  if (keyword?.name !== 'Keyword' || !target || !NAMES.has(target.name)) return undefined;
  const name = lowerText(target, doc);
  return REF_OPERATORS.has(lowerText(keyword, doc)) ? { ref: name } : { type: name };
}

/** `LOOP AT tab INTO DATA(x)`, `READ TABLE tab ... ASSIGNING FIELD-SYMBOL(<x>)`: a line of `tab`. */
function tableLine(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const first = declaration.parent?.firstChild;
  const read = first?.name === 'Keyword' && lowerText(first, doc) === 'read';
  if (!first || (first.name !== 'LOOP' && !read)) return undefined;
  for (let node = first.nextSibling; node; node = node.nextSibling) {
    if (NAMES.has(node.name)) return { like: lowerText(node, doc) };
  }
  return undefined;
}

/** The typing of an inline declaration, from its constructor expression or table statement. */
function inlineTyping(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const operator = nextOf(declaration);
  return operator?.name === 'Operator' ? constructed(operator, doc) : tableLine(declaration, doc);
}

/** The statement a declared name belongs to (through `VALUE( )` and BEGIN OF ... END OF). */
function statementOf(node: SyntaxNode): SyntaxNode | null {
  let n = node.parent;
  while (n && n.name !== 'Statement')
    n = n.name === 'ParenGroup' || n.name === 'StructBlock' ? n.parent : null;
  return n;
}

/** Records what a walk visits into a scope. */
class Recorder {
  readonly scope: Scope = {
    names: new Map(),
    declared: new Map(),
    data: new Map(),
    types: new Map(),
    classes: new Map(),
    members: [],
    interfaces: [],
    parameters: new Map(),
  };
  // Open structures by the start of their StructBlock.
  private readonly structs = new Map<number, Typing>();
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
    const label = this.doc.sliceString(node.from, node.to);
    const owner = definitionOf(node);
    const inside = !owner || owner.from === this.root?.from;
    // A structure's component is a name only after the structure's (`ls-comp`).
    const component = isComponent(node);
    // A class or interface seen from outside: only its method names are global names.
    if (!component && (inside || METHODS.has(keyword))) {
      if (!this.scope.names.has(label)) this.scope.names.set(label, type);
      const key = label.toLowerCase();
      if (!this.scope.declared.has(key) && !this.ownName(node))
        this.scope.declared.set(key, node.from - this.base);
    }
    if (inside) this.record(node, label, type, keyword);
  };

  /** Whether `node` names the procedure that is this scope (`FORM f`): no local name. */
  private ownName(node: SyntaxNode): boolean {
    const head = node.parent;
    if (!this.root || !PROCEDURES.has(this.root.name) || head?.name !== 'BlockHeader') return false;
    return head.parent?.from === this.root.from && HEADERS.has(prevOf(node)?.name ?? '');
  }

  /** Records the typing of a name of this scope, and what it declares of a class. */
  private record(node: SyntaxNode, label: string, type: string, keyword: string): void {
    // A parameter belongs to its method: another method may type the same name otherwise.
    const method = keyword ? null : this.methodOf(node);
    if (method) return this.parameter(node, label, method);
    const parent = node.parent?.name;
    if (parent === 'StructBlock') this.structPart(node, label, keyword);
    else this.typing(node, label, keyword);
    if (parent === 'BlockHeader') this.header(node, label, type);
    // A component belongs to its structure, not to the class.
    else if (this.definition && !isComponent(node)) this.member(node, label, keyword);
  }

  /** Records the typing of a name outside BEGIN OF ... END OF. */
  private typing(node: SyntaxNode, label: string, keyword: string): void {
    const parent = node.parent;
    const typing =
      parent?.name === 'InlineDeclaration'
        ? inlineTyping(parent, this.doc)
        : typeClause(node, this.doc);
    if (typing)
      (keyword === 'types' ? this.scope.types : this.scope.data).set(label.toLowerCase(), typing);
  }

  /**
   * Records a structure name or component: `BEGIN OF s, comp TYPE t, ...`, also over statements
   * (`DATA BEGIN OF s.` `DATA comp TYPE t.` ...): the StructBlock spans BEGIN OF to END OF.
   */
  private structPart(node: SyntaxNode, label: string, keyword: string) {
    const block = node.parent as SyntaxNode;
    const own = structName(node);
    const typing: Typing = own
      ? { components: new Map(), label }
      : { ...typeClause(node, this.doc), label };
    if (own) this.structs.set(block.from, typing);
    // A component, or a structure inside another: part of the enclosing structure.
    const outer = own ? block.parent : block;
    const key = label.toLowerCase();
    if (outer?.name === 'StructBlock') this.structs.get(outer.from)?.components?.set(key, typing);
    else (keyword === 'types' ? this.scope.types : this.scope.data).set(key, typing);
  }

  /** Records a class or interface definition from its header. */
  private header(node: SyntaxNode, label: string, type: string): void {
    const block = node.parent?.parent;
    if (type !== 'class' && type !== 'interface') return;
    if (!block || lowerText(nextOf(node) ?? node, this.doc) === 'implementation') return;
    const parent = nameAfter(node, 'from', this.doc);
    this.scope.classes.set(label.toLowerCase(), {
      label,
      from: block.from - this.base,
      parent: parent ? lowerText(parent, this.doc) : undefined,
    });
  }

  /** Records a member, an implemented interface or a method parameter of the class scope. */
  private member(node: SyntaxNode, label: string, keyword: string): void {
    const kind = MEMBERS.get(keyword);
    if (kind) {
      const option = { label, type: kind[0], boost: 1 };
      this.scope.members.push({ option, isStatic: kind[1] });
    }
    if (keyword === 'interfaces') this.scope.interfaces.push(label.toLowerCase());
    if (METHODS.has(keyword))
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
  private parameter(node: SyntaxNode, label: string, method: MethodParameters): void {
    const key = label.toLowerCase();
    method.options.push({ label, type: 'variable', boost: 1 });
    if (!method.declared.has(key)) method.declared.set(key, node.from - this.base);
    const typing = typeClause(node, this.doc);
    if (typing) method.data.set(key, typing);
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

/** The global scope: the parts of the top-level nodes, in document order. */
function globalScope(tree: Tree, doc: Text): Scope {
  const scope = new Recorder(null, doc, 0).scope;
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    const part = blockScope(globalsByBlock, node, false, doc);
    for (const [label, type] of part.names)
      if (!scope.names.has(label)) scope.names.set(label, type);
    for (const [key, at] of part.declared)
      if (!scope.declared.has(key)) scope.declared.set(key, node.from + at);
    for (const [key, typing] of part.data) scope.data.set(key, typing);
    for (const [key, typing] of part.types) scope.types.set(key, typing);
    for (const [key, info] of part.classes)
      scope.classes.set(key, { ...info, from: node.from + info.from });
  }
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

/** Where completion runs: the scopes around it and the class it is in. */
export interface Place {
  tree: Tree;
  doc: Text;
  global: Scope;
  /** The enclosing procedure body's scope. */
  local?: Scope | undefined;
  /** The enclosing method's name, lower-cased (`zif~m` for an interface method). */
  method?: string | undefined;
  /** The enclosing class or interface. */
  owner?: ClassInfo | undefined;
}

/** The text of the name after a block's opening keyword: `METHOD zif~m` gives `zif~m`. */
function blockName(block: SyntaxNode, doc: Text): string {
  const first = block.firstChild?.firstChild;
  const name = first && nextOf(first);
  if (!name) return '';
  const selector = nextOf(name);
  const end = selector?.name === 'InterfaceSelector' ? (nextOf(selector) ?? selector) : name;
  return doc.sliceString(name.from, end.to).toLowerCase();
}

/** The scopes and class around `pos`. */
export function placeAt(tree: Tree, pos: number, doc: Text): Place {
  const place: Place = { tree, doc, global: scopeOf(tree, null, doc) };
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    const inside = node.from < pos && pos <= node.to;
    if (inside && PROCEDURES.has(node.name) && !place.local) {
      place.local = scopeOf(tree, node, doc);
      if (node.name === 'MethodBlock') place.method = blockName(node, doc);
    }
    if (inside && DEFINITIONS.has(node.name)) {
      place.owner = place.global.classes.get(blockName(node, doc));
      return place;
    }
  }
  return place;
}

/** A class with the classes it inherits from, as far as the document defines them. */
export function lineage(place: Place, key: string | undefined): ClassInfo[] {
  const chain: ClassInfo[] = [];
  for (let info = key ? place.global.classes.get(key) : undefined; info;) {
    if (chain.includes(info)) break;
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
  return block ? scopeOf(place.tree, block, place.doc) : new Recorder(block, place.doc, 0).scope;
}

/**
 * The method around the place, as the class or interface that declares it gives it (`METHOD zif~m`
 * reads `zif`'s `m`, an inherited one the superclass's): its parameters and where the block is.
 */
export function methodAt(place: Place): { parameters: MethodParameters; from: number } | null {
  const [owner, method] = place.method?.includes('~')
    ? place.method.split('~')
    : [place.owner?.label.toLowerCase(), place.method];
  if (method === undefined) return null;
  for (const info of lineage(place, owner)) {
    const parameters = classScope(place, info).parameters.get(method);
    if (parameters) return { parameters, from: info.from };
  }
  return null;
}

/**
 * The typing of a data name at the place: local, then the method's parameters, then the class's
 * attributes (inherited too), then global.
 */
function dataTyping(place: Place, key: string): Typing | undefined {
  const local = place.local?.data.get(key) ?? methodAt(place)?.parameters.data.get(key);
  if (local) return local;
  for (const info of lineage(place, place.owner && place.owner.label.toLowerCase())) {
    const found = classScope(place, info).data.get(key);
    if (found) return found;
  }
  return place.global.data.get(key);
}

/** The typing of a type name at the place, looked up as dataTyping does. */
function typeTyping(place: Place, key: string): Typing | undefined {
  const local = place.local?.types.get(key);
  if (local) return local;
  for (const info of lineage(place, place.owner && place.owner.label.toLowerCase())) {
    const found = classScope(place, info).types.get(key);
    if (found) return found;
  }
  return place.global.types.get(key);
}

/** Follows `type` and `like` to a typing that tells a class or components, if the document does. */
function resolve(place: Place, typing: Typing | undefined): Typing | undefined {
  for (let i = 0; typing && i < MAX_STEPS; i++) {
    if (typing.ref || typing.components) return typing;
    if (typing.like) typing = dataTyping(place, typing.like);
    else typing = typing.type ? typeTyping(place, typing.type) : undefined;
  }
  return undefined;
}

/** An attribute's typing in a class or the classes it inherits from. */
function attributeTyping(place: Place, owner: string, key: string): Typing | undefined {
  for (const info of lineage(place, owner)) {
    const found = classScope(place, info).data.get(key);
    if (found) return found;
  }
  return undefined;
}

/**
 * The members a class or interface declares, with those of its interfaces as `zif~name`; none of
 * the interfaces in `open` (those whose members are being read: `INTERFACES lif` in lif).
 */
function ownMembers(
  place: Place,
  info: ClassInfo,
  statics: boolean,
  open: Set<string>,
): Completion[] {
  const scope = classScope(place, info);
  const own = scope.members.filter((m) => m.isStatic || !statics).map((m) => m.option);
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
 * The members of a class or interface (and those it inherits; implemented interfaces' as
 * `zif~name`), only static ones for `=>`. Null if the document does not define it.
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
    .filter((option) => !seen.has(option.label) && seen.add(option.label));
  open.delete(key);
  return members;
}

/** The typing a chain starts from: `me`, `super`, a class before `=>` / `~`, or data. */
function chainStart(place: Place, name: string, selector: string): Typing | undefined {
  const owner = place.owner?.label.toLowerCase();
  if (selector === '=>' || selector === '~') return { ref: name };
  if (name === 'me') return owner === undefined ? undefined : { ref: owner };
  if (name === 'super') {
    const parent = owner && place.global.classes.get(owner)?.parent;
    return parent ? { ref: parent } : undefined;
  }
  return dataTyping(place, name);
}

/** The typing of `name` reached from `typing` (the part before it); `selector` follows `name`. */
function chainStep(place: Place, typing: Typing | undefined, name: string, selector: string) {
  if (selector === '=>' || selector === '~') return { ref: name };
  const resolved = resolve(place, typing);
  if (resolved?.components) return resolved.components.get(name);
  return resolved?.ref ? attributeTyping(place, resolved.ref, name) : undefined;
}

/** The typing a selector chain reaches before its last selector. */
function chainTyping(place: Place, path: readonly string[]): Typing | undefined {
  let typing = chainStart(place, path[0]?.toLowerCase() ?? '', path[1] ?? '');
  for (let i = 2; i + 1 < path.length; i += 2) {
    typing = chainStep(place, typing, path[i]?.toLowerCase() ?? '', path[i + 1] ?? '');
  }
  return typing;
}

/**
 * The options after a selector chain (`lo->`, `zcl=>`, `ls-sub-`, `zif~`): members of a class or
 * interface the document defines, or components of a structure it types. Null if it does not tell.
 */
export function membersAfter(place: Place, path: readonly string[]): Completion[] | null {
  const selector = path.at(-1);
  const resolved = resolve(place, chainTyping(place, path));
  if (resolved?.ref && selector !== '-')
    return classMembers(place, resolved.ref, selector === '=>');
  const components = selector === '-' || selector === '->' ? resolved?.components : undefined;
  return components
    ? [...components.values()].map((c) => ({ label: c.label ?? '', type: 'property' }))
    : null;
}

// Occurrences and declarations of a name, for occurrence highlighting and hover: a name a
// procedure declares is local to it; any other is global and hidden in procedures that declare
// their own. Class attributes count as global names.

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

/** The start of the declaration of `key` local to the procedure around `pos`, if it has one. */
function localDeclaration(state: EditorState, pos: number, key: string): number | undefined {
  const tree = syntaxTree(state);
  const proc = procedureAt(tree, pos);
  const at = proc ? scopeOf(tree, proc, state.doc).declared.get(key) : undefined;
  return proc && at !== undefined ? proc.from + at : undefined;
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
 * Every occurrence of the name `node` refers to, in its scope (including `node`): in `ranges`
 * only, if given, as the editor marks only what it shows.
 */
export function occurrences(
  state: EditorState,
  node: SyntaxNode,
  ranges?: readonly Range[],
): SyntaxNode[] {
  const key = lowerText(node, state.doc);
  const proc = procedureAt(syntaxTree(state), node.to);
  if (proc && localDeclaration(state, node.to, key) !== undefined)
    return find(state, within(proc, ranges), key, () => true);
  // A global name: not in procedures that declare their own (memoized per procedure).
  const hidden = new Map<number, boolean>();
  return find(state, within(syntaxTree(state).topNode, ranges), key, (n) => {
    const around = procedureAt(syntaxTree(state), n.to);
    if (!around) return true;
    let own = hidden.get(around.from);
    if (own === undefined)
      hidden.set(around.from, (own = localDeclaration(state, n.to, key) !== undefined));
    return !own;
  });
}

/**
 * The declaration of the name `node` refers to, if the document has it: in the procedure around,
 * then the global scope, then the class around (inherited too), then any class definition.
 */
export function declarationOf(state: EditorState, node: SyntaxNode): SyntaxNode | null {
  const key = lowerText(node, state.doc);
  const tree = syntaxTree(state);
  // Scopes keep where declarations start: the name there is a leaf of the current tree.
  const local = localDeclaration(state, node.to, key);
  if (local !== undefined) return tree.resolve(local, 1);
  const place = placeAt(tree, node.to, state.doc);
  const method = methodAt(place);
  const parameter = method?.parameters.declared.get(key);
  if (method && parameter !== undefined) return tree.resolve(method.from + parameter, 1);
  const global = place.global.declared.get(key);
  if (global !== undefined) return tree.resolve(global, 1);
  const owner = lineage(place, place.owner?.label.toLowerCase());
  for (const info of [...owner, ...place.global.classes.values()]) {
    const found = classScope(place, info).declared.get(key);
    if (found !== undefined) return tree.resolve(info.from + found, 1);
  }
  return null;
}
