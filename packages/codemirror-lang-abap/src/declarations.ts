// What a block of a document declares, read from the syntax tree: the names of its declaring
// statements, block headers and inline declarations, with what these say of them.
import type { Completion } from '@codemirror/autocomplete';
import type { Text } from '@codemirror/state';
import { IterMode, type SyntaxNode } from '@lezer/common';

import { chainEnd, operandText } from './chains.ts';
import { DEFINITIONS, isStatementNode, NAMES, PROCEDURES, SELECTORS } from './nodes.ts';
import { isWord, lowerText, nextOf, prevOf } from './siblings.ts';
import {
  type Component,
  type Include,
  inlineTyping,
  rangeClause,
  type Typing,
  typeClause,
} from './typing.ts';

/**
 * The namespaces ABAP keeps names in: data objects, data types, classes and interfaces,
 * procedures called by name alone (FORM, FUNCTION, MODULE), and macros. A name in one never hides
 * one in another: `DATA foo TYPE foo` and `PERFORM foo` may name three declarations.
 */
export const NAMESPACES = ['data', 'type', 'class', 'procedure', 'macro'] as const;
export type Namespace = (typeof NAMESPACES)[number];

/**
 * A declared name. Its positions count from the start of the block that declares it, since what a
 * block declares is kept with its tree, which an edit before the block moves; those of a global
 * name from the document's start.
 */
export interface Declaration {
  /** The name as completion offers it. */
  option: Completion;
  /** Where the name starts. */
  at: number;
  /**
   * Where code starts to see it: after the statement of an inline declaration (`DATA(x) = x + 1`
   * reads another x) or in the GROUP BY of its LOOP, after its item of a declaring statement
   * (`DATA: a LIKE a, b LIKE a`).
   */
  from: number;
  typing?: Typing | undefined;
  /** Of a class or interface; one only announced has none (`CLASS c DEFINITION DEFERRED`). */
  definition?: ClassInfo | undefined;
}

/** A class or interface definition. */
export interface ClassInfo {
  /** Its name as written. */
  label: string;
  /** That name lower-cased. */
  key: string;
  /** The start of its block. */
  from: number;
  /** INHERITING FROM, lower-cased. */
  parent?: string | undefined;
  /** FRIENDS / GLOBAL FRIENDS, lower-cased. */
  friends: string[];
}

/** The parameters of a method or event. */
export interface Parameters {
  /** By lower-cased name. */
  names: Map<string, Declaration>;
  returning?: Declaration;
}

/**
 * Who sees a class member: its section. Interface members are public, in a class that lists the
 * interface in its PROTECTED or PRIVATE SECTION that section's.
 */
export type Visibility = 'public' | 'protected' | 'private';

/** What a class or interface declares: attributes, methods, events, types and aliases. */
export interface Member extends Declaration {
  /** CLASS-DATA, CLASS-METHODS, CONSTANTS, TYPES, CLASS-EVENTS: reachable with `=>`. */
  isStatic: boolean;
  visibility: Visibility;
  /** What an alias stands for, lower-cased: `lif~m` of `ALIASES a FOR lif~m`. */
  alias?: string | undefined;
  /** Those of a method or event. */
  parameters?: Parameters;
}

/** What a procedure, a class or interface definition, or the code outside them declares. */
export interface Scope {
  /**
   * The first declaration of each name in a procedure or the code outside, by namespace and
   * lower-cased name. A procedure's own name belongs to the code outside it.
   */
  declared: Record<Namespace, Map<string, Declaration>>;
  /** The members of a definition, by lower-cased name. */
  members: Map<string, Member>;
  /** The interfaces a definition lists (INTERFACES), lower-cased, with their section. */
  interfaces: { name: string; visibility: Visibility }[];
  /**
   * Where each name starts that stands where it is declared, counted like Declaration.at: also
   * parameters and structure components.
   */
  declaring: Set<number>;
}

/** A scope that declares nothing. */
export const emptyScope = (): Scope => ({
  declared: {
    data: new Map(),
    type: new Map(),
    class: new Map(),
    procedure: new Map(),
    macro: new Map(),
  },
  members: new Map(),
  interfaces: [],
  declaring: new Set(),
});

/**
 * Adds a declaration unless its name has one, in any case: the first counts, but the definition
 * of a class over a statement that announces it.
 */
export function declare<T extends Declaration>(names: Map<string, T>, declaration: T): void {
  const key = declaration.option.label.toLowerCase();
  const first = names.get(key);
  if (!first || (declaration.definition && !first.definition)) names.set(key, declaration);
}

// Statements that declare names, by their first keyword: the completion type of the names, and
// whether `=>` reaches them as members of a class.
const DECLARING = new Map<string, [type: string, isStatic: boolean]>([
  ['types', ['type', true]],
  ['constants', ['constant', true]],
  ['class-data', ['variable', true]],
  ['methods', ['method', false]],
  ['class-methods', ['method', true]],
  ['events', ['event', false]],
  ['class-events', ['event', true]],
  // An alias takes the kind of what it stands for when read (resolve.ts memberNamed).
  ['aliases', ['method', false]],
  ...[
    'data',
    'statics',
    'parameters',
    'parameter',
    'select-options',
    'ranges',
    'field-symbols',
    'tables',
    'nodes',
  ].map((word): [string, [string, boolean]] => [word, ['variable', false]]),
]);

// Blocks whose header declares a name, by the header's first node: the name's completion type and
// namespace.
const HEADERS = new Map<string, [type: string, namespace: Namespace]>([
  ['CLASS', ['class', 'class']],
  ['INTERFACE', ['interface', 'class']],
  ['FORM', ['function', 'procedure']],
  ['FUNCTION', ['function', 'procedure']],
  ['MODULE', ['function', 'procedure']],
  ['DEFINE', ['function', 'macro']],
]);

/** The name after a block header's opening keyword: `m` of `METHOD m.`, `zif` of `METHOD zif~m.` */
export function headerName(header: SyntaxNode): SyntaxNode | null {
  const name = nextOf(header.firstChild!);
  return name && NAMES.has(name.name) ? name : null;
}

/**
 * The name after a block's opening keyword as written, '' if none: `METHOD zif~m` gives `zif~m`.
 * The outline shows it; lookups lower-case it.
 */
export function blockName(block: SyntaxNode, doc: Text): string {
  const name = headerName(block.firstChild!);
  return name ? doc.sliceString(name.from, chainEnd(name).to) : '';
}

/**
 * Where code starts to see what the inline declaration `node` declares: at the end of its
 * statement, also one that a structure without an END holds, the line of a LOOP at its GROUP BY.
 */
function seenFrom(node: SyntaxNode, doc: Text): number {
  let part = node;
  while (part.parent!.name !== 'StructBlock' && !isStatementNode(part.parent!)) part = part.parent!;
  const isLoop = part.parent!.firstChild!.name === 'LOOP';
  let end: SyntaxNode | null = part;
  while (end && end.name !== '.') {
    if (isLoop && isWord(end, 'group', doc)) return end.from;
    end = nextOf(end);
  }
  return (end ?? part.parent!).to;
}

/** One of the declarations a statement chains: `a TYPE i` of `DATA: a TYPE i, b.` */
interface Item {
  /** The statement's keyword, lower-cased. */
  keyword: string;
  /** The item's first node: a name, or all of BEGIN OF ... END. */
  first: SyntaxNode;
  /** Whether a colon right after the keyword chained items with `,`. */
  chained: boolean;
}

const isSeparator = (node: SyntaxNode, chained = true): boolean =>
  node.name === '.' || (chained && node.name === ',');

/**
 * The items among `node` and the nodes after it, in a statement of `keyword`: at its start, after
 * a colon right behind the keyword (`DATA: a, b.`) and each `,` of that chain, and of each further
 * statement a structure holds (`DATA BEGIN OF s. DATA a TYPE i. DATA END OF s.`).
 */
function itemsFrom(node: SyntaxNode | null, keyword: string, doc: Text): Item[] {
  const items: Item[] = [];
  let expected: 'keyword' | 'item' | undefined = 'item';
  let chained = node?.parent?.name === 'StructBlock';
  for (; node; node = nextOf(node)) {
    if (node.name === '.') {
      expected = 'keyword';
      chained = false;
    } else if (node.name === ':') {
      if (expected === 'item') chained = true;
    } else if (node.name === ',') {
      if (chained) expected = 'item';
    } else if (expected === 'keyword') {
      keyword = lowerText(node, doc);
      expected = 'item';
    } else if (expected === 'item') {
      items.push({ keyword, first: node, chained });
      expected = undefined;
    }
  }
  return items;
}

/** Where the item that starts at `first` ends: at its `,` (when chained) or `.`. */
function itemEnd(first: SyntaxNode, chained = true): number {
  let end: SyntaxNode | null = first;
  while (end && !isSeparator(end, chained)) end = nextOf(end);
  return end ? end.from : first.parent!.to;
}

/** The names after the keyword `word` in the item of `first`: `a b` of `FRIENDS a b`. */
function namesAfter(first: SyntaxNode, word: string, doc: Text): SyntaxNode[] {
  const names: SyntaxNode[] = [];
  let isAfter = false;
  for (let node = nextOf(first); node && !isSeparator(node); node = nextOf(node)) {
    if (!isAfter) isAfter = isWord(node, word, doc);
    else if (NAMES.has(node.name)) names.push(node);
    else break;
  }
  return names;
}

/**
 * The name of the structure, mesh or enumeration a StructBlock declares: `s` of `BEGIN OF s` and
 * `BEGIN OF ENUM s`. Null for one that only holds declarations: `SELECTION-SCREEN BEGIN OF BLOCK
 * b`, `DATA BEGIN OF COMMON PART c`.
 */
function structName(block: SyntaxNode, doc: Text): SyntaxNode | null {
  const of = nextOf(block.firstChild!);
  let name = of && nextOf(of);
  if (name && (isWord(name, 'enum', doc) || isWord(name, 'mesh', doc))) name = nextOf(name);
  return name && NAMES.has(name.name) ? name : null;
}

/** The structure that holds the values of the enumeration `name`: `s` of `ENUM e STRUCTURE s`. */
function valueStructure(name: SyntaxNode | null, doc: Text): SyntaxNode | null {
  const word = name && nextOf(name);
  const structure = isWord(word, 'structure', doc) ? nextOf(word!) : null;
  return structure && NAMES.has(structure.name) ? structure : null;
}

/** The name after BEGIN OF that `node` repeats in `END OF [ENUM|MESH] name [STRUCTURE s]`, else null. */
export function openingName(node: SyntaxNode, doc: Text): SyntaxNode | null {
  let of = prevOf(node);
  if (isWord(of, 'structure', doc)) {
    const name = prevOf(of!);
    return name && valueStructure(openingName(name, doc), doc);
  }
  if (isWord(of, 'enum', doc) || isWord(of, 'mesh', doc)) of = prevOf(of!);
  const block = of && prevOf(of);
  return block?.name === 'StructBlock' ? structName(block, doc) : null;
}

/** The parameter at `node`, if it is typed or in parentheses: `p TYPE i`, `p LIKE x`, `VALUE(p)`. */
function parameterAt(node: SyntaxNode, doc: Text): SyntaxNode | null {
  const next = nextOf(node);
  if (next?.name === 'ParenGroup') {
    const passed = lowerText(node, doc);
    return passed === 'value' || passed === 'reference' ? next.getChild('Identifier') : null;
  }
  const isTyped = isWord(next, 'type', doc) || isWord(next, 'like', doc);
  return isTyped && NAMES.has(node.name) ? node : null;
}

// The words of a FORM header that an untyped parameter may directly follow, TABLE as the end of
// `TYPE STANDARD TABLE`.
const BEFORE_PARAMETER = new Set(['using', 'changing', 'tables', 'table']);

/** Reads what the nodes of a document declare into a scope. */
export class DeclarationReader {
  readonly scope: Scope = emptyScope();
  private readonly doc: Text;
  /** Where positions count from. */
  private readonly start: number;
  /** The section being read of a class or interface definition, null outside definitions. */
  private visibility: Visibility | null = null;

  constructor(doc: Text, start: number) {
    this.doc = doc;
    this.start = start;
  }

  /** Reads what a procedure or a class or interface definition declares for the code in it. */
  readInside(block: SyntaxNode): void {
    if (DEFINITIONS.has(block.name)) this.visibility = 'public';
    if (block.name === 'FormBlock') this.formParameters(block.firstChild!);
    for (let node = block.firstChild; node; node = node.nextSibling) this.read(node);
  }

  /**
   * Reads what a node and those in it declare for the code around it. A procedure, definition or
   * macro in it gives its name only.
   */
  read(root: SyntaxNode): void {
    // The ABAP tree, also where abapWithSql mounts SQL trees.
    root.cursor(IterMode.IgnoreMounts).iterate((ref) => {
      const { name } = ref;
      if (PROCEDURES.has(name) || DEFINITIONS.has(name) || name === 'DefineBlock')
        return this.header(ref.node);
      if (name === 'SectionBlock') this.section(ref.node);
      if (name === 'Statement') this.statement(ref.node);
      if (name === 'InlineDeclaration') this.inline(ref.node);
      return true;
    });
  }

  /** Reads what a statement declares, or those that a structure or selection screen block holds. */
  private statement(statement: SyntaxNode): void {
    const first = statement.firstChild!;
    this.items(nextOf(first), lowerText(first, this.doc));
  }

  /** Reads `DATA(x)`, `FINAL(x)`, `FIELD-SYMBOL(<x>)`. */
  private inline(declaration: SyntaxNode): void {
    const name = declaration.getChild('VariableDefinition') ?? declaration.getChild('FieldSymbol');
    if (!name) return;
    const typing = inlineTyping(declaration, this.doc);
    const from = seenFrom(declaration, this.doc);
    declare(this.scope.declared.data, this.declaration(name, 'variable', from, typing));
  }

  /** Reads the section the statements after it are in: PUBLIC, PROTECTED or PRIVATE SECTION. */
  private section(block: SyntaxNode): void {
    this.visibility = lowerText(block.firstChild!.firstChild!, this.doc) as Visibility;
  }

  /** Reads the name a block gives the code around it, and what a definition says of its class. */
  private header(block: SyntaxNode): boolean {
    const header = block.firstChild!;
    const name = headerName(header);
    const kind = HEADERS.get(header.firstChild!.name);
    if (!name || !kind || isWord(nextOf(name), 'implementation', this.doc)) return false;
    const [type, namespace] = kind;
    const declaration = this.declaration(name, type, name.from);
    if (namespace === 'class') {
      const [parent] = namesAfter(name, 'from', this.doc);
      declaration.definition = {
        label: this.text(name),
        key: lowerText(name, this.doc),
        from: block.from - this.start,
        parent: parent && lowerText(parent, this.doc),
        friends: namesAfter(name, 'friends', this.doc).map((n) => lowerText(n, this.doc)),
      };
    }
    declare(this.scope.declared[namespace], declaration);
    return false;
  }

  /** Reads the parameters of `FORM f USING p VALUE(q) CHANGING r TYPE i TABLES t RAISING cx`. */
  private formParameters(header: SyntaxNode): void {
    let prev = header.firstChild!;
    let keyword = prev;
    for (let node = nextOf(prev); node && !isWord(node, 'raising', this.doc); node = nextOf(node)) {
      const isUntyped = node.name === 'Identifier' && this.expectsParameter(prev, keyword);
      const parameter = parameterAt(node, this.doc) ?? (isUntyped ? node : null);
      if (parameter) declare(this.scope.declared.data, this.parameter(parameter));
      if (node.name === 'Keyword') keyword = node;
      prev = node;
    }
  }

  /**
   * Whether a name in a FORM header is an untyped parameter, by the token and the last keyword
   * before it: not the form's name, a type or its part, or a component of a table key.
   */
  private expectsParameter(prev: SyntaxNode, keyword: SyntaxNode): boolean {
    if (prev === keyword) {
      const word = lowerText(prev, this.doc);
      return (
        BEFORE_PARAMETER.has(word) || (word === 'key' && isWord(prevOf(prev), 'default', this.doc))
      );
    }
    return !SELECTORS.has(prev.name) && !isWord(keyword, 'key', this.doc);
  }

  /** Reads the items among `node` and the nodes after it, see itemsFrom. */
  private items(node: SyntaxNode | null, keyword: string): void {
    for (const item of itemsFrom(node, keyword, this.doc)) this.item(item);
  }

  /** Reads what an item of a statement declares. */
  private item(item: Item): void {
    const { keyword, first } = item;
    if (first.name === 'StructBlock') return this.struct(item);
    // `METHODS lif~m REDEFINITION` declares nothing.
    if (!NAMES.has(first.name) || nextOf(first)?.name === 'InterfaceSelector') return;
    if (keyword === 'interfaces') this.interface(first);
    else if (keyword === 'class' || keyword === 'interface') this.announced(first, keyword);
    else if (DECLARING.has(keyword))
      this.add(first, keyword, itemEnd(first, item.chained), this.details(item));
  }

  /** Records an interface that INTERFACES lists, which only definitions have. */
  private interface(name: SyntaxNode): void {
    this.scope.interfaces.push({ name: lowerText(name, this.doc), visibility: this.visibility! });
  }

  /**
   * Records a class or interface that a statement only names: `CLASS c DEFINITION DEFERRED`,
   * `INTERFACE lif LOAD`. Its definition may stand elsewhere.
   */
  private announced(name: SyntaxNode, type: string): void {
    const at = name.from - this.start;
    const option = { label: this.text(name), type, boost: 1 };
    declare(this.scope.declared.class, { option, at, from: at });
  }

  /** What the item that declares the name `first` says of it. */
  private details({
    keyword,
    first,
    chained,
  }: Item): Pick<Member, 'typing' | 'alias' | 'parameters'> {
    switch (keyword) {
      case 'methods':
      case 'class-methods':
      case 'events':
      case 'class-events':
        return { parameters: this.signature(first, chained) };
      case 'aliases': {
        const [target] = namesAfter(first, 'for', this.doc);
        const alias = target && operandText(target, this.doc);
        return { alias, typing: { like: alias } };
      }
      case 'select-options':
      case 'ranges':
        return { typing: rangeClause(nextOf(first), this.doc) };
      // A work area for the dictionary's table or structure of that name.
      case 'tables':
      case 'nodes':
        return { typing: { type: lowerText(first, this.doc), externalType: true } };
      default:
        return { typing: typeClause(nextOf(first), this.doc) };
    }
  }

  /** The parameters after a method's or event's name: `IMPORTING p TYPE i RETURNING VALUE(r) TYPE t`. */
  private signature(name: SyntaxNode, chained: boolean): Parameters {
    const parameters: Parameters = { names: new Map() };
    // An event handler's have no types: `FOR EVENT e OF c IMPORTING p sender`.
    for (const parameter of namesAfter(name, 'importing', this.doc))
      declare(parameters.names, this.parameter(parameter));
    let isReturning = false;
    for (let node = nextOf(name); node && !isSeparator(node, chained); node = nextOf(node)) {
      isReturning ||= isWord(node, 'returning', this.doc);
      const parameter = parameterAt(node, this.doc);
      if (!parameter) continue;
      const declaration = this.parameter(parameter);
      declare(parameters.names, declaration);
      if (isReturning) parameters.returning = declaration;
    }
    return parameters;
  }

  /** The declaration of a parameter, alone or in `VALUE( )`. */
  private parameter(name: SyntaxNode): Declaration {
    const parent = name.parent!;
    const typing = typeClause(nextOf(parent.name === 'ParenGroup' ? parent : name), this.doc);
    return this.declaration(name, 'variable', name.from, typing);
  }

  /** Reads BEGIN OF ... END OF: a structure, an enumeration, or declarations it only holds. */
  private struct({ keyword, first: block }: Item): void {
    const name = DECLARING.has(keyword) ? structName(block, this.doc) : null;
    if (!name) this.items(block.firstChild, keyword);
    else if (isWord(prevOf(name), 'enum', this.doc)) this.enumeration(name);
    else this.add(name, keyword, itemEnd(block), { typing: this.structure(name, keyword) });
  }

  /**
   * The structure with the name `name`. One that is not closed yet also holds the statements
   * after it: what they declare is read on its own.
   */
  private structure(name: SyntaxNode, keyword: string): Typing {
    const components: (Component | Include)[] = [];
    for (const item of itemsFrom(name.parent!.firstChild, keyword, this.doc)) {
      if (item.keyword === keyword) components.push(...this.component(item, name));
      else if (item.keyword === 'include') components.push(...this.include(item.first, name));
      else this.item(item);
    }
    return { components };
  }

  /** The component an item of the structure `outer` declares: a name or a structure in it. */
  private component({ keyword, first }: Item, outer: SyntaxNode): Component[] {
    if (first.name === 'StructBlock') {
      const name = structName(first, this.doc);
      return name ? [this.part(name, outer, this.structure(name, keyword))] : [];
    }
    if (!NAMES.has(first.name)) return [];
    return [this.part(first, outer, typeClause(nextOf(first), this.doc))];
  }

  /**
   * What `INCLUDE TYPE t AS group RENAMING WITH SUFFIX s` gives the structure `outer`, `how` its
   * TYPE or STRUCTURE: the components of `t`, and `group` for all of them.
   */
  private include(how: SyntaxNode, outer: SyntaxNode): (Component | Include)[] {
    const include = typeClause(how, this.doc);
    if (!include) return [];
    const [group] = namesAfter(how, 'as', this.doc);
    const [suffix] = namesAfter(how, 'suffix', this.doc);
    const taken = { include, suffix: suffix ? this.text(suffix) : '' };
    return group ? [taken, this.part(group, outer, include)] : [taken];
  }

  /** Reads `BEGIN OF ENUM e [STRUCTURE s]`: a type, and its values as constants or as those of `s`. */
  private enumeration(name: SyntaxNode): void {
    const block = name.parent!;
    const end = itemEnd(block);
    this.add(name, 'types', end);
    const values: SyntaxNode[] = [];
    for (const item of itemsFrom(block.firstChild, 'types', this.doc)) {
      if (item.keyword !== 'types') this.item(item);
      else if (NAMES.has(item.first.name)) values.push(item.first);
    }
    const structure = valueStructure(name, this.doc);
    if (structure) {
      const components = values.map((value) => this.part(value, structure));
      this.add(structure, 'constants', end, { typing: { components } });
    } else for (const value of values) this.add(value, 'constants', end);
  }

  /** A component of the structure `outer`. */
  private part(name: SyntaxNode, outer: SyntaxNode, typing?: Typing): Component {
    this.scope.declaring.add(name.from - this.start);
    return { label: this.text(name), at: name.from - outer.from, typing };
  }

  /** Records a name a statement declares, seen from `end` on: in a definition a member. */
  private add(
    name: SyntaxNode,
    keyword: string,
    end: number,
    details: Pick<Member, 'typing' | 'alias' | 'parameters'> = {},
  ): void {
    const [type, isStatic] = DECLARING.get(keyword)!;
    const { scope, visibility } = this;
    if (visibility === null) {
      const names = scope.declared[keyword === 'types' ? 'type' : 'data'];
      declare(names, { ...this.declaration(name, type, end), ...details });
    } else {
      const declaration = this.declaration(name, type === 'variable' ? 'property' : type, end);
      declare(scope.members, { ...declaration, ...details, isStatic, visibility });
    }
  }

  /** The declaration of the name `name`, which code sees from `from` on. */
  private declaration(name: SyntaxNode, type: string, from: number, typing?: Typing): Declaration {
    const at = name.from - this.start;
    this.scope.declaring.add(at);
    return {
      option: { label: this.text(name), type, boost: 1 },
      at,
      from: from - this.start,
      typing,
    };
  }

  private text(node: SyntaxNode): string {
    return this.doc.sliceString(node.from, node.to);
  }
}
