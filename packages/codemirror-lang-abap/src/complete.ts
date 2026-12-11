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
  snippet('CASE ${value}.\n\tWHEN ${1}.\n\t\t${}\n\tWHEN OTHERS.\nENDCASE.', {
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

/** The names declared in a procedure body (`from`, `to`), as completions. */
interface Scope {
  from: number;
  to: number;
  names: Completion[];
}

/** The global names and those of each procedure, of one syntax tree. */
interface Scopes {
  global: Completion[];
  procedures: Scope[];
}

const scopesByTree = new WeakMap<Tree, Scopes>();

const asOptions = (found: ReadonlySet<string>): Completion[] =>
  [...found].map((label) => ({ label, type: 'variable', boost: 1 }));

/** Whether TYPE or LIKE follows the name: `name TYPE i`, a declared name. */
function typed(node: SyntaxNode, doc: Text): boolean {
  const next = node.nextSibling;
  if (next?.name !== 'Keyword') return false;
  const word = doc.sliceString(next.from, next.to).toLowerCase();
  return word === 'type' || word === 'like';
}

/**
 * Names the document declares: `name TYPE ...` / `name LIKE ...` (DATA, TYPES, parameters,
 * components), inline declarations and field symbols, split into the global ones and those
 * local to each procedure. Computed once per syntax tree.
 */
function declaredNames(tree: Tree, doc: Text): Scopes {
  const cached = scopesByTree.get(tree);
  // Stryker disable next-line ConditionalExpression: a cache, computing again gives the same.
  if (cached) return cached;
  const global = new Set<string>();
  const procedures: { from: number; to: number; found: Set<string> }[] = [];
  let local: Set<string> | null = null;
  tree.iterate({
    enter(node) {
      const name = node.name;
      if (PROCEDURES.has(name)) {
        local = new Set();
        procedures.push({ from: node.from, to: node.to, found: local });
        return;
      }
      const declared =
        name === 'VariableDefinition' ||
        name === 'FieldSymbol' ||
        (name === 'Identifier' && typed(node.node, doc));
      if (declared) (local ?? global).add(doc.sliceString(node.from, node.to));
    },
    leave(node) {
      if (PROCEDURES.has(node.name)) local = null;
    },
  });
  const scopes: Scopes = {
    global: asOptions(global),
    procedures: procedures.map(({ from, to, found }) => ({ from, to, names: asOptions(found) })),
  };
  // Stryker disable next-line all: a cache, see above.
  scopesByTree.set(tree, scopes);
  return scopes;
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
  const { global, procedures } = declaredNames(tree, context.state.doc);
  const local = procedures.find((p) => p.from < context.pos && context.pos <= p.to)?.names ?? [];
  // The word being typed is no declared name of its own.
  // A local name shadows a global one of the same name: offer it once.
  const shadowed = new Set(local.map((option) => option.label));
  const names = [...local, ...global.filter((option) => !shadowed.has(option.label))].filter(
    (option) => option.label !== word.text,
  );
  return { from: word.from, options: [...names, ...WORD_OPTIONS], validFor: /^<?[\w%$/-]*$/u };
}
