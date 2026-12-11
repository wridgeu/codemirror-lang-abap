import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  snippetCompletion as snippet,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree, TreeCursor } from '@lezer/common';
import { parser } from 'lezer-abap';
import {
  CONSTANTS,
  CONTEXT_KEYWORDS,
  EVENTS,
  FUNCTIONS,
  KEYWORDS,
  OPERATOR_WORDS,
  SELF,
  SYSTEM_VARIABLES,
  TYPE_POSITION_TYPES,
  TYPES,
} from 'lezer-abap/words';

// Block keywords are the parser's all-caps terms (END_OF_DEFINITION: END-OF-DEFINITION).
// Stryker disable Regex: the other node names are capitalized words or punctuation.
const BLOCK_WORDS = parser.nodeSet.types
  .map((type) => type.name)
  .filter((name) => /^[A-Z_]+$/u.test(name) && name !== 'CATCH_SYSTEM_EXCEPTIONS')
  .map((name) => name.replaceAll('_', '-'));
// Stryker restore Regex

const options = (words: readonly string[], type: string): Completion[] =>
  words.map((label) => ({ label, type }));

/** Snippets for the common blocks, in the SAP pretty printer layout. */
export const abapSnippets: readonly Completion[] = [
  snippet('IF ${condition}.\n\t${}\nENDIF.', { label: 'IF', detail: 'block', type: 'keyword' }),
  snippet('IF ${condition}.\n\t${}\nELSE.\n\t\nENDIF.', {
    label: 'IF',
    detail: '/ ELSE block',
    type: 'keyword',
  }),
  snippet('CASE ${1:value}.\n\tWHEN ${2}.\n\t\t${3}\n\tWHEN OTHERS.\nENDCASE.', {
    label: 'CASE',
    detail: 'block',
    type: 'keyword',
  }),
  snippet('LOOP AT ${table} INTO DATA(${line}).\n\t${}\nENDLOOP.', {
    label: 'LOOP',
    detail: 'AT ... INTO DATA( )',
    type: 'keyword',
  }),
  snippet('LOOP AT ${table} ASSIGNING FIELD-SYMBOL(<${line}>).\n\t${}\nENDLOOP.', {
    label: 'LOOP',
    detail: 'AT ... ASSIGNING FIELD-SYMBOL( )',
    type: 'keyword',
  }),
  snippet('DO ${count} TIMES.\n\t${}\nENDDO.', { label: 'DO', detail: 'block', type: 'keyword' }),
  snippet('WHILE ${condition}.\n\t${}\nENDWHILE.', {
    label: 'WHILE',
    detail: 'block',
    type: 'keyword',
  }),
  snippet('TRY.\n\t\t${}\n\tCATCH ${cx_root} INTO DATA(${error}).\nENDTRY.', {
    label: 'TRY',
    detail: 'block',
    type: 'keyword',
  }),
  snippet('METHOD ${name}.\n\t${}\nENDMETHOD.', {
    label: 'METHOD',
    detail: 'implementation',
    type: 'keyword',
  }),
  snippet('CLASS ${name} DEFINITION.\n\tPUBLIC SECTION.\n\t\t${}\nENDCLASS.', {
    label: 'CLASS',
    detail: 'definition',
    type: 'keyword',
  }),
  snippet('CLASS ${name} IMPLEMENTATION.\n\t${}\nENDCLASS.', {
    label: 'CLASS',
    detail: 'implementation',
    type: 'keyword',
  }),
  snippet('SELECT ${fields} FROM ${table}\n\tWHERE ${condition}\n\tINTO TABLE @DATA(${result}).', {
    label: 'SELECT',
    detail: 'INTO TABLE @DATA( )',
    type: 'keyword',
  }),
];

// Keywords are offered in upper case, the other words as ABAP style writes them: lower case.
const WORD_OPTIONS = [
  ...options(
    [
      ...new Set([
        ...[...KEYWORDS, ...CONTEXT_KEYWORDS, ...OPERATOR_WORDS, ...EVENTS].map((word) =>
          word.toUpperCase(),
        ),
        ...BLOCK_WORDS,
      ]),
    ],
    'keyword',
  ),
  ...options([...TYPES, ...TYPE_POSITION_TYPES], 'type'),
  ...options(FUNCTIONS, 'function'),
  ...options(CONSTANTS, 'constant'),
  ...options([...SELF, ...SYSTEM_VARIABLES], 'variable'),
  ...abapSnippets,
];

// Inside these nodes no word is completed (literal text, comments, pragmas).
const NO_COMPLETION = new Set([
  'LineComment',
  'String',
  'StringTemplate',
  'TemplateEscape',
  'Pragma',
]);
// Names follow `<` (field symbols), and may hold `-` (keywords), `/` (namespaces), `%` and `$`.
const WORD_BEFORE = /<?[\w%$/-]*/u; // matchBefore anchors it at the cursor
// The name of an inline declaration being typed: `DATA(na`, `@DATA(na`, `FIELD-SYMBOL(<na`.
const NEW_NAME = /(?<![\w-])(?:data|final|field-symbol)\(<?[\w%$/]*/iu;
// Names declared in these bodies are local: they are offered only inside the same body.
const PROCEDURES = new Set(['MethodBlock', 'FormBlock', 'FunctionBlock', 'ModuleBlock']);

// Declared names per syntax tree, by the start of their procedure body (-1: global names).
const namesByTree = new WeakMap<Tree, Map<number, Completion[]>>();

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
// Nodes that hold a name (`PARAMETERS p(10)` reads `p` as a TypeName).
const NAMES = new Set(['Identifier', 'TypeName', 'FieldSymbol']);
// FORM parameters follow these keywords, a name or `VALUE( )`.
const FORM_PARAMETER_AFTER = new Set(['using', 'changing', 'tables']);

/** A declared name: its node, completion type and the declaring statement's keyword ('' else). */
type Visit = (node: SyntaxNode, type: string, keyword: string) => void;

/** A node's text, lower-cased. */
const lowerText = (node: SyntaxNode, doc: Text): string =>
  doc.sliceString(node.from, node.to).toLowerCase();

/** Whether TYPE or LIKE follows the name: `name TYPE i`, a declared name. */
function typed(node: SyntaxNode, doc: Text): boolean {
  const next = node.nextSibling;
  if (next?.name !== 'Keyword') return false;
  const text = lowerText(next, doc);
  return text === 'type' || text === 'like';
}

/** The nodes from `node` on, with the nodes inside BEGIN OF ... END OF in their place. */
function flat(node: SyntaxNode | null, out: SyntaxNode[] = []): SyntaxNode[] {
  for (; node; node = node.nextSibling) {
    if (node.name === 'StructBlock') flat(node.firstChild, out);
    else out.push(node);
  }
  return out;
}

/** Whether a name after `prev` (and `before` it) starts a declaration: `DATA: a, BEGIN OF b`. */
function heads(prev: SyntaxNode, before: SyntaxNode | null, keyword: SyntaxNode): boolean {
  if (prev.name === ',' || prev.name === ':' || prev === keyword) return true;
  return prev.name === 'Keyword' && before?.name === 'BEGIN';
}

/**
 * The names a declaring statement declares: the first name of each chained part (`DATA: a, b`,
 * `BEGIN OF s`, `DATA x(10)`), and parameters (`IMPORTING p TYPE i`). Not the types after TYPE.
 */
function declarations(keyword: SyntaxNode, type: string, doc: Text, visit: Visit): void {
  const text = lowerText(keyword, doc);
  let prev = keyword;
  let before: SyntaxNode | null = null;
  for (const node of flat(keyword.nextSibling)) {
    if (NAMES.has(node.name) && heads(prev, before, keyword)) {
      // Components of BEGIN OF ... END OF are fields, whatever the statement declares.
      const component = prev.name === ',' && node.parent?.name === 'StructBlock';
      visit(node, component ? 'variable' : type, component ? '' : text);
    } else if (node.name === 'Identifier' && typed(node, doc)) {
      visit(node, 'variable', '');
    }
    before = prev;
    prev = node;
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
  for (let node = name.nextSibling, prev = name; node; prev = node, node = node.nextSibling) {
    if (node.name === 'Keyword' && lowerText(node, doc) === 'raising') return;
    const value = node.name === 'ParenGroup' ? node.getChild('Identifier') : null;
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
  const name = first.nextSibling;
  // `METHOD zif~m` implements an interface method: no name of its own.
  if (!name || !NAMES.has(name.name) || name.nextSibling?.name === 'InterfaceSelector')
    return false;
  visit(name, type, '');
  if (parameters && first.name === 'FORM') formParameters(name, doc, visit);
  return false;
}

/**
 * Visits the names declared under `scope`: those of declaring statements (DATA, TYPES, METHODS,
 * ...), block headers (CLASS, FORM, ...), inline declarations and field symbols. The global scope
 * leaves procedure bodies out but visits their names.
 */
function walk(tree: Tree, scope: SyntaxNode | null, doc: Text, visit: Visit): void {
  const cursor = (scope ?? tree.topNode).cursor();
  for (let depth = 0; ; depth++) {
    if (!enter(cursor, scope !== null, doc, visit) || !cursor.firstChild()) {
      // Next node: a sibling, or that of a parent; never beyond the scope's root node.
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
  if (!local && PROCEDURES.has(name)) {
    // A METHOD only repeats the name of its METHODS declaration: skipped, as are most procedures.
    const first = name === 'MethodBlock' ? null : cursor.node.firstChild;
    if (first) header(first, doc, visit, false);
    return false;
  }
  if (name === 'VariableDefinition' || name === 'FieldSymbol') visit(cursor.node, 'variable', '');
  return true;
}

/**
 * Names declared under `scope`, each with the completion type of its declaration (class, method,
 * function, interface, type, constant or variable). The global scope leaves procedure bodies out;
 * a body is scanned only when completing inside it. Computed once per syntax tree.
 */
function declaredNames(tree: Tree, scope: SyntaxNode | null, doc: Text): Completion[] {
  let cache = namesByTree.get(tree);
  if (!cache) namesByTree.set(tree, (cache = new Map()));
  const key = scope?.from ?? -1;
  const cached = cache.get(key);
  // Stryker disable next-line ConditionalExpression: a cache, computing again gives the same.
  if (cached) return cached;
  const found = new Map<string, string>();
  walk(tree, scope, doc, (node, type) => {
    const label = doc.sliceString(node.from, node.to);
    if (!found.has(label)) found.set(label, type);
  });
  const names = [...found].map(([label, type]) => ({ label, type, boost: 1 }));
  // Stryker disable next-line all: a cache, see above.
  cache.set(key, names);
  return names;
}

/** The procedure body around `pos` (from `MethodBlock` to `ModuleBlock`), if any. */
function procedureAt(tree: Tree, pos: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    if (PROCEDURES.has(node.name) && node.from < pos && pos <= node.to) return node;
  }
  return null;
}

/**
 * Completion source for ABAP: keywords, built-in types, functions and constants, block snippets
 * and the names declared in the document (those of other procedures left out). Nothing inside
 * comments, literals or pragmas.
 */
export function abapCompletion(context: CompletionContext): CompletionResult | null {
  const tree = syntaxTree(context.state);
  if (NO_COMPLETION.has(tree.resolveInner(context.pos, -1).name)) return null;
  // A new name: nothing to complete it from.
  if (context.matchBefore(NEW_NAME)) return null;
  const word = context.matchBefore(WORD_BEFORE);
  if (!word || (word.from === word.to && !context.explicit)) return null;
  const doc = context.state.doc;
  const procedure = procedureAt(tree, context.pos);
  const global = declaredNames(tree, null, doc);
  const local = procedure ? declaredNames(tree, procedure, doc) : [];
  // The word being typed is no declared name of its own.
  // A local name shadows a global one of the same name: offer it once.
  const shadowed = new Set(local.map((option) => option.label));
  const names = [...local, ...global.filter((option) => !shadowed.has(option.label))].filter(
    (option) => option.label !== word.text,
  );
  return { from: word.from, options: [...names, ...WORD_OPTIONS], validFor: /^<?[\w%$/-]*$/u };
}
