import {
  bracketMatchingHandle,
  continuedIndent,
  foldNodeProp,
  indentNodeProp,
  indentService,
  LanguageSupport,
  LRLanguage,
  type TreeIndentContext,
} from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { NodeProp, type NodeType, type SyntaxNode } from '@lezer/common';
import type { LRParser } from '@lezer/lr';
import { parser } from 'lezer-abap';
import { EVENTS } from 'lezer-abap/words';

import { abapCompletionSource, type KeywordCase } from './complete.ts';

export {
  abapCompletion,
  abapCompletionPath,
  type AbapCompletionPath,
  abapSnippets,
  type KeywordCase,
} from './complete.ts';

/** Options of abap(). */
export interface AbapConfig {
  /**
   * The case of the keywords completion offers: `auto` (the default) writes them as the word typed
   * so far (`if` gives lower case, `IF` or nothing typed upper case); `upper` and `lower` always.
   */
  keywordCase?: KeywordCase;
}

// Closing keywords are the grammar's END... terms (ENDIF, END_OF_DEFINITION, END of END OF): the
// node names are derived from the parser, not listed again.
const CLOSERS = new Set(
  parser.nodeSet.types.map((t) => t.name).filter((name) => name.startsWith('END')),
);
// The opening keyword sits in the block's BlockHeader while the closer is the header's sibling, and
// bracket matching scans siblings: the header carries the pairing and hands over its keyword.
const closedBy = { BlockHeader: [...CLOSERS], BEGIN: ['END'] };
const openedBy: Record<string, string[]> = Object.fromEntries(
  [...CLOSERS].map((close) => [close, ['BlockHeader']]),
);
openedBy['END'] = ['BEGIN'];

/** The block's closing keyword node, or null while the block is still unclosed. */
function closer(node: SyntaxNode): SyntaxNode | null {
  let last = node.lastChild;
  // Stryker disable next-line OptionalChaining: block nodes always have children.
  if (last?.name === '.') last = last.prevSibling;
  return last && CLOSERS.has(last.name) ? last : null;
}

/** A range to fold, as foldNodeProp functions return it. */
interface FoldRange {
  from: number;
  to: number;
}

// Blocks fold from the end of their first line (multi-line headers too) to the closing keyword.
// (foldable() drops ranges that end on that line: a block on one line does not fold.)
function foldBlock(node: SyntaxNode, state: EditorState): FoldRange | null {
  const close = closer(node);
  return close && { from: state.doc.lineAt(node.from).to, to: close.from };
}

// Brackets fold from the end of their first line to the `)`, or to their end when unclosed.
function foldGroup(node: SyntaxNode, state: EditorState): FoldRange {
  const close = node.lastChild;
  return { from: state.doc.lineAt(node.from).to, to: close?.name === ')' ? close.from : node.to };
}

// Branches, sections and report events have no closing keyword: they fold to the end of their
// last statement.
function foldOpen(node: SyntaxNode, state: EditorState): FoldRange {
  return { from: state.doc.lineAt(node.from).to, to: node.to };
}

// ENDIF, END-OF-DEFINITION, END OF ...: the closer node names as source words.
const CLOSING = [...CLOSERS]
  .map((n) => (n === 'END' ? String.raw`end\s+of` : n.replaceAll('_', '-')))
  .join('|');
const BRANCH = String.raw`else(?:if)?|catch|cleanup`;
const SECTION = String.raw`(?:public|protected|private)\s+section`;
// Report events: the lezer-abap word list plus AT SELECTION-SCREEN / LINE-SELECTION / ... / PFnn.
const EVENT = String.raw`${EVENTS.join('|')}|at\s+(?:selection-screen|line-selection|user-command|pf\d\d?)`;
// A keyword ends at a blank, a period or the line end: `cleanup( )`, `endif-x` and `when_x` are names.
const WORD_END = String.raw`(?=[\s.]|$)`;
const blockEnd = new RegExp(`^\\s*(?:${CLOSING}|${BRANCH})${WORD_END}`, 'iu');
const branchEnd = new RegExp(`^\\s*(?:${CLOSING}|${BRANCH}|when)${WORD_END}`, 'iu');
const sectionEnd = new RegExp(`^\\s*(?:${SECTION}|endclass)${WORD_END}`, 'iu');
const eventEnd = new RegExp(`^\\s*(?:${EVENT}|form|class|module)${WORD_END}`, 'iu');
// Lines to reindent as they are typed: a closer, branch, section or event keyword alone on its line
// once the blank or period after it is typed (so a name such as `endif_flag` is never reindented),
// or `)` / `]`. Anchored at the end, so typing on after the keyword does not reindent again.
const reindentOnInput = new RegExp(
  `^\\s*(?:(?:${CLOSING}|${BRANCH}|when|${SECTION}|${EVENT}|form|class|module)[\\s.]|[)\\]])$`,
  'iu',
);
/** An indentation function, as indentNodeProp takes it. */
type IndentRule = (cx: TreeIndentContext) => number | null;

const indentBy = (end: RegExp): IndentRule => continuedIndent({ except: end });
// As the SAP pretty printer: CATCH / CLEANUP one level in, the protected body two.
function tryIndent(cx: TreeIndentContext): number {
  if (/^\s*endtry(?=[\s.]|$)/iu.test(cx.textAfter)) return cx.baseIndent;
  if (/^\s*(?:catch|cleanup)(?=[\s.]|$)/iu.test(cx.textAfter)) return cx.baseIndent + cx.unit;
  return cx.baseIndent + 2 * cx.unit;
}

/** Whether a node has no closing keyword of its own: a branch, a report event or a section. */
const openEnded = (name: string): boolean =>
  name.endsWith('Branch') || name === 'EventBlock' || name === 'SectionBlock';

/** The text that ends an open-ended node: the next branch, section or event, or a closer. */
function endOf(name: string): RegExp {
  if (name === 'EventBlock') return eventEnd;
  return name === 'SectionBlock' ? sectionEnd : branchEnd;
}

/**
 * Indentation of a line after an open-ended child (WHEN branch, class section, report event)
 * that the line does not end: the child's body goes on there, though the child's node stops at
 * its last statement. Null when no such child comes before the line.
 */
function openChildIndent(cx: TreeIndentContext): number | null {
  const child = cx.node.childBefore(cx.pos);
  if (!child || !openEnded(child.name) || endOf(child.name).test(cx.textAfter)) return null;
  return cx.lineIndent(child.from) + cx.unit;
}

/** `rule`, unless the line continues an open-ended child (openChildIndent). */
const continuingChild =
  (rule: IndentRule): IndentRule =>
  (cx) =>
    openChildIndent(cx) ?? rule(cx);

/** Fold range function of a node type: blocks to their closer, open-ended nodes to their end. */
function foldFor(type: NodeType): typeof foldBlock | undefined {
  if (openEnded(type.name)) return foldOpen;
  // A multi-line `VALUE #( ... )` or argument list folds inside its brackets.
  if (type.name === 'ParenGroup') return foldGroup;
  // Stryker disable next-line StringLiteral: foldBlock folds nothing without a closing keyword.
  return type.name.endsWith('Block') ? foldBlock : undefined;
}

/** Indentation function of a node type. */
function indentFor(type: NodeType): IndentRule | undefined {
  const name = type.name;
  if (type.isTop) return continuingChild(() => 0);
  if (name === 'TryBlock') return continuingChild(tryIndent);
  if (name.endsWith('Block')) return continuingChild(indentBy(blockEnd));
  // ParenGroup / BracketGroup get CodeMirror's delimited indentation from their bracket props.
  return name === 'Statement' ? continuedIndent() : undefined;
}

// LRParser.configure copies the parser with Object.assign onto a new object, which V8 keeps in
// dictionary mode, and every parse step reads the parser's fields. A copy made inside a
// constructor stays in fast mode and parses about a third faster (measured 10.6 against 14.8 ms
// for 2000 lines). Only `language.parser` gets the copy: a consumer's own
// `abapLanguage.configure(...)` or `parser.configure(...)` works but takes the slower path.
function FastCopy(this: object, source: object): void {
  Object.assign(this, source);
}

const language = LRLanguage.define({
  name: 'abap',
  parser: parser.configure({
    // Smaller leaf buffers let an edit reuse more of the old tree: a keystroke then reparses
    // about one statement instead of a whole method or class.
    bufferLength: 128,
    props: [
      foldNodeProp.add(foldFor),
      indentNodeProp.add(indentFor),
      // Branch and event headers have no closer of their own: no handle, so no mismatch mark.
      bracketMatchingHandle.add({
        BlockHeader: (node) => (node.parent && closer(node.parent) ? node.firstChild : null),
      }),
      NodeProp.closedBy.add(closedBy),
      NodeProp.openedBy.add(openedBy),
    ],
  }),
  languageData: {
    // `"` comments work at any column (`*` only at column 1), so `"` is never auto-closed.
    commentTokens: { line: '"' },
    closeBrackets: { brackets: ['(', '[', '{', "'", '`', '|'] },
    // SAP namespaces (/scwm/cl_x), RAP names (%control) and `$` names are one word.
    wordChars: '/%$',
    indentOnInput: reindentOnInput,
  },
});
// `parser` is read-only in the types; the copy is the same parser, so it is replaced in place.
(language as { parser: LRParser }).parser = Reflect.construct(
  FastCopy,
  [language.parser],
  language.parser.constructor,
);

/** The ABAP language: syntax tree, highlighting, folding, indentation and keyword-pair matching. */
export const abapLanguage: LRLanguage = language;

// A `*` in column 1 starts a comment, and only there: such a line keeps no indentation. Any other
// line falls through (undefined) to the syntax tree's indentation.
const starComments = indentService.of((cx, pos) =>
  cx.textAfterPos(pos).startsWith('*') ? 0 : undefined,
);

/** ABAP language support for a CodeMirror editor, with completion of words, snippets and names. */
export function abap(config: AbapConfig = {}): LanguageSupport {
  const source = abapCompletionSource(config.keywordCase ?? 'auto');
  return new LanguageSupport(abapLanguage, [
    abapLanguage.data.of({ autocomplete: source }),
    starComments,
  ]);
}
