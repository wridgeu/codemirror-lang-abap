import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  snippetCompletion as snippet,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import type { Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';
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
// Names declared in these bodies are local: they are offered only inside the same body.
const PROCEDURES = new Set(['MethodBlock', 'FormBlock', 'FunctionBlock', 'ModuleBlock']);

// Declared names per syntax tree, by the start of their procedure body (-1: global names).
const namesByTree = new WeakMap<Tree, Map<number, Completion[]>>();

/** Whether TYPE or LIKE follows the name: `name TYPE i`, a declared name. */
function typed(node: SyntaxNode, doc: Text): boolean {
  const next = node.nextSibling;
  if (next?.name !== 'Keyword') return false;
  const word = doc.sliceString(next.from, next.to).toLowerCase();
  return word === 'type' || word === 'like';
}

/**
 * Names declared under `scope`: `name TYPE ...` / `name LIKE ...` (DATA, TYPES, parameters,
 * components), inline declarations and field symbols. The global scope leaves procedure bodies
 * out; a body is scanned only when completing inside it. Computed once per syntax tree.
 */
function declaredNames(tree: Tree, scope: SyntaxNode | null, doc: Text): Completion[] {
  let cache = namesByTree.get(tree);
  if (!cache) namesByTree.set(tree, (cache = new Map()));
  const key = scope?.from ?? -1;
  const cached = cache.get(key);
  // Stryker disable next-line ConditionalExpression: a cache, computing again gives the same.
  if (cached) return cached;
  const found = new Set<string>();
  (scope ?? tree.topNode).cursor().iterate((node) => {
    const name = node.name;
    if (!scope && PROCEDURES.has(name)) return false;
    const declared =
      name === 'VariableDefinition' ||
      name === 'FieldSymbol' ||
      (name === 'Identifier' && typed(node.node, doc));
    if (declared) found.add(doc.sliceString(node.from, node.to));
    return true;
  });
  const names = [...found].map((label) => ({ label, type: 'variable', boost: 1 }));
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
