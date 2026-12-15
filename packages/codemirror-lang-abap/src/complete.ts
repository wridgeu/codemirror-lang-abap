import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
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

import { CHAIN, SELECTORS } from './nodes.ts';
import {
  declaredMembers,
  expressionBindersAt,
  inStaticMethod,
  membersAfter,
  SELECTOR_PATTERN,
  sees,
} from './resolve.ts';
import {
  chainOf,
  chainStart,
  isTableIndex,
  lineage,
  lowerText,
  methodAt,
  type Place,
  placeAt,
  seesLocal,
} from './scope.ts';
import { ADDITIONS, COMMON_STATEMENTS, STATEMENT_FIRST_WORDS } from './statements.ts';

// Block keywords are the parser's all-caps terms (END_OF_DEFINITION: END-OF-DEFINITION).
// Stryker disable Regex: the other node names are capitalized words or punctuation.
const BLOCK_WORDS = parser.nodeSet.types
  .map((type) => type.name)
  .filter((name) => /^[A-Z_]+$/u.test(name) && name !== 'CATCH_SYSTEM_EXCEPTIONS')
  .map((name) => name.replaceAll('_', '-'));
// Stryker restore Regex

const options = (words: readonly string[], type: string): Completion[] =>
  words.map((label) => ({ label, type }));

/** The case completion writes keywords in: `auto` follows what is typed (upper when nothing is). */
export type KeywordCase = 'upper' | 'lower' | 'auto';

// Block snippets as template, label and detail, in the SAP pretty printer layout. Placeholders are
// lower case, so a whole template can be lower-cased.
const SNIPPETS: readonly (readonly [string, string, string])[] = [
  ['IF ${condition}.\n\t${}\nENDIF.', 'IF', 'block'],
  ['IF ${condition}.\n\t${}\nELSE.\n\t\nENDIF.', 'IF', '/ ELSE block'],
  ['CASE ${1:value}.\n\tWHEN ${2}.\n\t\t${3}\n\tWHEN OTHERS.\nENDCASE.', 'CASE', 'block'],
  ['LOOP AT ${table} INTO DATA(${line}).\n\t${}\nENDLOOP.', 'LOOP', 'AT ... INTO DATA( )'],
  [
    'LOOP AT ${table} ASSIGNING FIELD-SYMBOL(<${line}>).\n\t${}\nENDLOOP.',
    'LOOP',
    'AT ... ASSIGNING FIELD-SYMBOL( )',
  ],
  ['DO ${count} TIMES.\n\t${}\nENDDO.', 'DO', 'block'],
  ['WHILE ${condition}.\n\t${}\nENDWHILE.', 'WHILE', 'block'],
  ['TRY.\n\t\t${}\n\tCATCH ${cx_root} INTO DATA(${error}).\nENDTRY.', 'TRY', 'block'],
  ['METHOD ${name}.\n\t${}\nENDMETHOD.', 'METHOD', 'implementation'],
  ['CLASS ${name} DEFINITION.\n\tPUBLIC SECTION.\n\t\t${}\nENDCLASS.', 'CLASS', 'definition'],
  ['CLASS ${name} IMPLEMENTATION.\n\t${}\nENDCLASS.', 'CLASS', 'implementation'],
  [
    'SELECT ${fields} FROM ${table}\n\tWHERE ${condition}\n\tINTO TABLE @DATA(${result}).',
    'SELECT',
    'INTO TABLE @DATA( )',
  ],
  [
    'READ TABLE ${table} WITH KEY ${component} = ${value} INTO DATA(${line}).',
    'READ',
    'TABLE ... INTO DATA( )',
  ],
  [
    'CLASS ${name} DEFINITION FINAL CREATE PUBLIC.\n\tPUBLIC SECTION.\n\t\tMETHODS ${method}.\n' +
      '\tPROTECTED SECTION.\n\tPRIVATE SECTION.\nENDCLASS.\n\nCLASS ${name} IMPLEMENTATION.\n' +
      '\tMETHOD ${method}.\n\t\t${}\n\tENDMETHOD.\nENDCLASS.',
    'CLASS',
    'definition and implementation',
  ],
  [
    'METHODS ${name}\n\tIMPORTING\n\t\t${input} TYPE ${input_type}\n\tRETURNING\n' +
      '\t\tVALUE(${result}) TYPE ${result_type}.',
    'METHODS',
    'IMPORTING ... RETURNING',
  ],
  ['FORM ${name} USING ${parameter} TYPE ${type}.\n\t${}\nENDFORM.', 'FORM', 'subroutine'],
  [
    "CALL FUNCTION '${name}'\n\tEXPORTING\n\t\t${parameter} = ${value}\n\tEXCEPTIONS\n\t\tOTHERS = 1.",
    'CALL',
    'FUNCTION ... EXPORTING',
  ],
  ['DATA ${name} TYPE ${type}.', 'DATA', 'declaration'],
  ['DATA(${name}) = ${value}.', 'DATA', '( ) inline declaration'],
  [
    'TYPES: BEGIN OF ${name},\n         ${component} TYPE ${type},\n       END OF ${name}.',
    'TYPES',
    'BEGIN OF ... END OF',
  ],
  ['VALUE #( ${} )', 'VALUE', '#( ) constructor'],
  ['COND #( WHEN ${condition} THEN ${value} ELSE ${other} )', 'COND', '#( ) constructor'],
  ['SWITCH #( ${operand} WHEN ${case} THEN ${value} ELSE ${other} )', 'SWITCH', '#( ) constructor'],
];

/** The block snippets with their keywords in upper or lower case. */
const snippetsIn = (lower: boolean): Completion[] =>
  SNIPPETS.map((parts) => {
    const [template = '', label = '', detail = ''] = parts.map((t) =>
      lower ? t.toLowerCase() : t,
    );
    return snippet(template, { label, detail, type: 'keyword' });
  });

/** Snippets for the common blocks, in the SAP pretty printer layout. */
export const abapSnippets: readonly Completion[] = snippetsIn(false);

// Keyword spellings, as code writes them in upper case.
const KEYWORD_WORDS = [
  ...new Set([
    ...[...KEYWORDS, ...CONTEXT_KEYWORDS, ...OPERATOR_WORDS, ...EVENTS].map((word) =>
      word.toUpperCase(),
    ),
    ...BLOCK_WORDS,
  ]),
];
// The other words as ABAP style writes them: lower case.
const OTHER_OPTIONS = [
  ...options([...TYPES, ...TYPE_POSITION_TYPES], 'type'),
  ...options(FUNCTIONS, 'function'),
  ...options(CONSTANTS, 'constant'),
  ...options([...SELF, ...SYSTEM_VARIABLES], 'variable'),
];
// The options `me` and `super`, which a static method leaves out.
const SELF_OPTIONS = new Set(OTHER_OPTIONS.filter((o) => SELF.includes(o.label)));
// Word options with keywords in upper and in lower case.
const UPPER_OPTIONS = [...options(KEYWORD_WORDS, 'keyword'), ...OTHER_OPTIONS, ...abapSnippets];
const LOWER_OPTIONS = [
  ...options(
    KEYWORD_WORDS.map((word) => word.toLowerCase()),
    'keyword',
  ),
  ...OTHER_OPTIONS,
  ...snippetsIn(true),
];

// Keywords that start a statement: those whose first word (up to a dash) starts one.
const FIRST_WORDS = new Set(STATEMENT_FIRST_WORDS);
const STATEMENT_STARTS = new Set(
  KEYWORD_WORDS.filter(
    (word) => FIRST_WORDS.has(word) || FIRST_WORDS.has(word.split('-')[0] ?? ''),
  ),
);
// Word options with the keywords that fit boosted, by keyword case and statement word.
const rankedByStatement = new Map<string, Completion[]>();

/** The boost of a keyword that fits where the cursor is: see rankedWords. */
function fit(keyword: string, statementWord: string | null): number {
  if (statementWord !== null) return ADDITIONS.get(statementWord)?.has(keyword) ? 2 : 0;
  if (COMMON_STATEMENTS.has(keyword)) return 3;
  return STATEMENT_STARTS.has(keyword) ? 2 : 0;
}

/** Returns `option` with its statement-context boost, if any. */
function rankOption(option: Completion, statementWord: string | null): Completion {
  const boost = option.type === 'keyword' ? fit(option.label.toUpperCase(), statementWord) : 0;
  return boost ? { ...option, boost } : option;
}

/**
 * The word options, the keywords that fit ranked first: at a statement's start (no statement word)
 * the statement keywords, the common ones before the rare ones; the statement's additions inside
 * one.
 */
function rankedWords(lower: boolean, statementWord: string | null): Completion[] {
  const words = lower ? LOWER_OPTIONS : UPPER_OPTIONS;
  if (statementWord !== null && !ADDITIONS.has(statementWord)) return words;
  const key = `${lower}:${statementWord}`;
  let ranked = rankedByStatement.get(key);
  if (!ranked) {
    ranked = words.map((option) => rankOption(option, statementWord));
    rankedByStatement.set(key, ranked);
  }
  return ranked;
}

/**
 * The first word of the statement the word at `from` continues, lower-cased ('' if not a keyword:
 * an assignment), or null when the word starts a statement.
 */
function statementWordAt(tree: Tree, from: number, doc: Text): string | null {
  for (let node: SyntaxNode | null = tree.resolveInner(from, -1); node; node = node.parent) {
    if (node.name === '.') return null;
    if (node.name !== 'Statement' && node.name !== 'BlockHeader') continue;
    const first = node.firstChild;
    if (!first || first.from >= from) return null;
    return first.name === 'Identifier' ? '' : lowerText(first, doc);
  }
  return null;
}

/** Whether keywords go in lower case: always, never, or (auto) when the name typed is lower case. */
const lowerCase = (keywordCase: KeywordCase, typed: string): boolean =>
  keywordCase === 'lower' || (keywordCase === 'auto' && typed !== typed.toUpperCase());

// Inside these nodes no word is completed (literal text, comments, pragmas).
const NO_COMPLETION = new Set([
  'LineComment',
  'SqlComment',
  'String',
  'StringTemplate',
  'TemplateEscape',
  'Pragma',
]);
// The name of an inline declaration being typed, where the tree does not reach the cursor yet:
// `DATA( na`, `@DATA(na`, `FIELD-SYMBOL(<na`, but not a method `lo->data(`.
const NEW_NAME = /(?<![\w>~-])(?:data|final|field-symbol)\(\s*<?[\w%$/]*/iu;
// Names and selectors before the cursor: `lo->attr-comp`, `zcl=>`, `<fs>-`, `zif~`, `lr->*-`, `name`.
const PATH = /(?:<?[\w%$/]+>?(?:->\*)?(?:->|=>|~|-))*<?[\w%$/]*/u; // matchBefore anchors it at the cursor
// A selector or `>` right before a path: it follows a call or table expression (`get( )->`).
const AFTER_SELECTOR = /[->~]$/u;
// Keywords with a dash up to each dash (`CLASS-`, `END-OF-`): `class-me` is a keyword being typed.
const DASH_PREFIXES = new Set(
  [...KEYWORDS, ...CONTEXT_KEYWORDS, ...EVENTS, ...BLOCK_WORDS].flatMap((keyword) => {
    const parts = keyword.toUpperCase().split('-');
    return parts.slice(1).map((_, i) => `${parts.slice(0, i + 1).join('-')}-`);
  }),
);

/** What the cursor is in: the names and selectors before the name being typed, and that name. */
export interface AbapCompletionPath {
  /**
   * Names and the selectors after them, alternating: `['lo', '->', 'attr', '-']`. A call is its
   * name with `( )`, arguments left out (`'create( )'`), a table expression its name with `[ ]`
   * (`'tab[ ]'`), a constructor its operator too (`'NEW lcl( )'`). Empty for a plain name.
   */
  path: readonly string[];
  /** The name typed so far (empty right after a selector). */
  name: string;
}

/**
 * The selector chain before the cursor, as `completionPath` of `@codemirror/lang-javascript` gives
 * it, for completion sources that know more members than the document declares (a backend's
 * classes or dictionary): `lo_obj->attr-co` gives `{ path: ['lo_obj', '->', 'attr', '-'], name:
 * 'co' }`, `zcl_x=>` `{ path: ['zcl_x', '=>'], name: '' }`, `zcl_x=>create( iv = 1 )->` `{ path:
 * ['zcl_x', '=>', 'create( )', '->'], name: '' }`, `lt[ 1 ]-co` `{ path: ['lt[ ]', '-'], name:
 * 'co' }`, a plain name an empty path. A dash that continues a keyword (`CLASS-DA`) is part of the
 * name. Null when a selector follows something other than a name, call, or table expression.
 */
export function abapCompletionPath(context: CompletionContext): AbapCompletionPath | null {
  const match = pathBefore(context);
  if (!match) return null;
  if (AFTER_SELECTOR.test(context.state.sliceDoc(Math.max(0, match.from - 1), match.from))) {
    const head = callChainBefore(context, match.from);
    return head === null ? null : splitPath(head + match.text);
  }
  const split = splitPath(match.text);
  const head = match.text.slice(0, match.text.length - split.name.length);
  return DASH_PREFIXES.has(head.toUpperCase()) ? { path: [], name: match.text } : split;
}

// How far back CompletionContext.matchBefore looks on the cursor's line.
const MATCH_REACH = 250;
// PATH up to the end of a text.
const PATH_TO_END = new RegExp(`(?:${PATH.source})$`, 'u');

/**
 * The path matchBefore finds before the cursor, or null when matchBefore cut it at the start of
 * the text it reads: its rest would make another path (`efghij-` of `lo->abcdefghij-`).
 */
function pathBefore(context: CompletionContext): { from: number; text: string } | null {
  const match = context.matchBefore(PATH);
  if (!match || context.pos - match.from < MATCH_REACH) return match;
  const { doc } = context.state;
  if (match.from === doc.lineAt(match.from).from) return match;
  return doc.sliceString(match.from - 1, context.pos).search(PATH_TO_END) === 0 ? null : match;
}

const isChainGroup = (group: SyntaxNode | null): group is SyntaxNode =>
  group?.name === 'ParenGroup' || group?.name === 'Dereference' || isTableIndex(group);

/**
 * The text of the chain that ends with the selector before `pos` and passes a call or table
 * expression on the way (`lcl=>create( )->`, `lt[ 1 ]-`), as abapCompletionPath gives it; null if
 * the syntax tree reads none there.
 */
function callChainBefore(context: CompletionContext, pos: number): string | null {
  const { doc } = context.state;
  let last = syntaxTree(context.state).resolveInner(pos, -1);
  if (last.to !== pos) return null;
  let dash = '';
  // Before a name follows, the parser reads the dash after a call or table expression as a minus.
  if (last.name === 'Operator' && doc.sliceString(last.from, last.to) === '-') {
    const group = last.prevSibling;
    if (!isChainGroup(group) || group.to !== last.from) return null;
    last = group;
    dash = '-';
  } else if (!SELECTORS.has(last.name)) return null;
  const first = chainStart(last);
  const name = CHAIN.has(first.name) && !SELECTORS.has(first.name);
  return name ? chainOf(first, last, doc) + dash : null;
}

/** A path's text split at its selectors: `lo->attr-co` gives `['lo', '->', 'attr', '-']`, `co`. */
function splitPath(text: string): AbapCompletionPath {
  const parts = text.split(SELECTOR_PATTERN);
  const name = parts.pop() ?? '';
  return { path: parts, name };
}

/**
 * Adds the members of the class around the place and those it inherits from that it sees to
 * `names`. The names of all of them, lower case.
 */
function ownMembers(place: Place, names: Completion[]): Set<string> {
  const own = new Set<string>();
  for (const info of lineage(place, place.owner?.label.toLowerCase())) {
    for (const member of declaredMembers(place, info)) {
      own.add(member.option.label.toLowerCase());
      if (sees(place, info, member)) names.push(member.option);
    }
  }
  return own;
}

/**
 * The names declared where the cursor is, nearest first, by the rules lookups follow: the
 * procedure's own declared before it, the method's parameters, the members of the class and the
 * classes it inherits from that it sees, then the global names, then the methods of the classes
 * the document defines. A nearer name hides a farther one of the same name, in any case; a member
 * of the class around the place that it does not see hides only the method suggestions.
 */
function localNames(place: Place): Completion[] {
  const names =
    place.pos !== undefined ? expressionBindersAt(place.tree, place.pos, place.doc) : [];
  if (place.local) {
    for (const [key, option] of place.local.names) if (seesLocal(place, key)) names.push(option);
  }
  names.push(...(methodAt(place)?.parameters.options ?? []));
  return names;
}

function namesAt(place: Place): Completion[] {
  const names = localNames(place);
  const own = ownMembers(place, names);
  const seen = new Set<string>();
  const unseen = (key: string) => !seen.has(key) && !!seen.add(key);
  const nearest = names.filter((o) => unseen(o.label.toLowerCase()));
  // The global names are many: their keys are lower case already.
  for (const [key, option] of place.global.names) if (unseen(key)) nearest.push(option);
  for (const [key, option] of place.global.methods)
    if (!own.has(key) && unseen(key)) nearest.push(option);
  return nearest;
}

/**
 * The path completion completes at: `abapCompletionPath`'s, but a dash after a structure's name
 * selects a component even where it would continue a keyword (`line-` for LINE-COUNT).
 */
function pathAt(context: CompletionContext, place: Place): AbapCompletionPath | null {
  const path = abapCompletionPath(context);
  if (!path || path.path.length || !path.name.includes('-')) return path;
  const split = splitPath(path.name);
  return membersAfter(place, split.path)?.length ? split : path;
}

/**
 * A completion source for ABAP, writing keywords in `keywordCase`: keywords, built-in types,
 * functions and constants, block snippets and the names declared where the cursor is; after
 * `->`, `=>`, `~` or `-` the members of a class or the components of a structure the document
 * declares, and nothing else. Nothing inside comments, literals or pragmas, or while a new name
 * is typed (`DATA(na`).
 */
export function abapCompletionSource(keywordCase: KeywordCase): AbapCompletionSource {
  let source = SOURCES.get(keywordCase);
  if (!source) SOURCES.set(keywordCase, (source = completionSource(keywordCase)));
  return source;
}

/** A synchronous completion source. */
type AbapCompletionSource = (context: CompletionContext) => CompletionResult | null;

/**
 * Whether the options still fit what is typed: a word, and a `-` in it only where an option has
 * one (MOVE-CORRESPONDING) and it does not follow a structure's name. Elsewhere the `-` selects a
 * component (`ls-`): ask again.
 */
function continues(text: string, offered: readonly Completion[], place: Place): boolean {
  if (!/^<?[\w%$/-]*$/u.test(text)) return false;
  if (!text.includes('-')) return true;
  const typed = text.toLowerCase();
  if (!offered.some((o) => o.label.toLowerCase().startsWith(typed))) return false;
  return !membersAfter(place, splitPath(text).path)?.length;
}

/** Whether the cursor is in the name of an inline declaration, between its parentheses. */
function inNewName(context: CompletionContext, tree: Tree): boolean {
  if (tree.length < context.pos) return !!context.matchBefore(NEW_NAME);
  for (let node: SyntaxNode | null = tree.resolveInner(context.pos, -1); node; node = node.parent) {
    if (node.name !== 'InlineDeclaration') continue;
    const open = node.getChild('(');
    const close = node.getChild(')');
    return !!open && open.to <= context.pos && (!close || context.pos <= close.from);
  }
  return false;
}

// One source per keyword case, so abap() registers the same function each time.
const SOURCES = new Map<KeywordCase, AbapCompletionSource>();

/** Whether the cursor sits in a comment, literal, pragma, or inline declaration name. */
export function isNoCompletion(context: CompletionContext, tree: Tree): boolean {
  return NO_COMPLETION.has(tree.resolveInner(context.pos, -1).name) || inNewName(context, tree);
}

/** The completion source of abapCompletionSource. */
function completionSource(keywordCase: KeywordCase): AbapCompletionSource {
  return (context) => {
    const tree = syntaxTree(context.state);
    if (isNoCompletion(context, tree)) return null;
    const place = placeAt(tree, context.pos, context.state.doc);
    const path = pathAt(context, place);
    if (!path) return null;
    if (!path.path.length) return completeWord(context, place, path.name, keywordCase);
    const from = context.pos - path.name.length;
    const members = membersAfter(place, path.path);
    return members?.length ? { from, options: members, validFor: /^[\w%$/~]*$/u } : null;
  };
}

/** A plain word can name a declaration or start a keyword, including one with a dash. */
function completeWord(
  context: CompletionContext,
  place: Place,
  name: string,
  keywordCase: KeywordCase,
): CompletionResult | null {
  if (!name && !context.explicit) return null;
  const from = context.pos - name.length;
  const names = namesAt(place).filter((option) => option.label !== name);
  const statementWord = statementWordAt(place.tree, from, place.doc);
  const lower = lowerCase(keywordCase, name);
  const words = rankedWords(lower, statementWord);
  // A static method runs without an instance: no `me`, no `super`.
  const own = inStaticMethod(place) ? words.filter((o) => !SELF_OPTIONS.has(o)) : words;
  const offered = [...names, ...own];
  // The keywords' case follows what is typed: `I` offers IF, `If` asks again for `if`.
  const validFor = (text: string) =>
    lowerCase(keywordCase, text) === lower && continues(text, offered, place);
  return { from, options: offered, validFor };
}

/**
 * The completion source `abap()` registers: keywords in the case typed (upper case until a lower
 * case letter is typed), built-in types, functions and constants, block snippets, declared names,
 * and after `->`, `=>`, `~` or `-` the members of a class or the components of a structure.
 */
export const abapCompletion: CompletionSource = abapCompletionSource('auto');
