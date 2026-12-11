import {
  bracketMatchingHandle,
  delimitedIndent,
  foldNodeProp,
  indentNodeProp,
  LanguageSupport,
  LRLanguage
} from '@codemirror/language';
import { NodeProp } from '@lezer/common';
import { parser } from 'lezer-abap';

// Closing keywords are the grammar's END... terms (ENDIF, END_OF_DEFINITION, END of END OF): the
// node names are derived from the parser, not listed again.
const CLOSERS = new Set(
  parser.nodeSet.types.map((t) => t.name).filter((name) => /^END[A-Z_]*$/.test(name))
);
// The opening keyword sits in the block's BlockHeader while the closer is the header's sibling, and
// bracket matching scans siblings: the header carries the pairing and hands over its keyword.
const closedBy = { BlockHeader: [...CLOSERS], BEGIN: ['END'] };
const openedBy = Object.fromEntries([...CLOSERS].map((close) => [close, ['BlockHeader']]));
openedBy.END = ['BEGIN'];

/** The block's closing keyword node, or null while the block is still unclosed. */
function closer(node) {
  let last = node.lastChild;
  if (last?.name === '.') last = last.prevSibling;
  return last && CLOSERS.has(last.name) ? last : null;
}

// Blocks fold from the end of their first line (multi-line headers too) to the closing keyword.
function foldBlock(node, state) {
  const from = state.doc.lineAt(node.from).to;
  const close = closer(node);
  return close && close.from > from ? { from, to: close.from } : null;
}

// Branches, sections and report events have no closing keyword: they fold to the end of their
// last statement.
function foldOpen(node, state) {
  const from = state.doc.lineAt(node.from).to;
  return node.to > from ? { from, to: node.to } : null;
}

// ENDIF, END-OF-DEFINITION, END OF ...: the closer node names as source words.
const CLOSING = [...CLOSERS]
  .map((n) => (n === 'END' ? String.raw`end\s+of` : n.toLowerCase().replaceAll('_', '-')))
  .join('|');
const BRANCH = String.raw`else(?:if)?\b|catch\b|cleanup\b`;
const SECTION = String.raw`(?:public|protected|private)\s+section\b`;
const blockEnd = new RegExp(`^\\s*(?:(?:${CLOSING})\\b|${BRANCH})`, 'i');
const branchEnd = new RegExp(`^\\s*(?:(?:${CLOSING})\\b|${BRANCH}|when\\b)`, 'i');
const sectionEnd = new RegExp(`^\\s*(?:${SECTION}|endclass\\b)`, 'i');
const EVENT = String.raw`initialization\b|start-of-selection\b|end-of-selection\b|top-of-page\b|end-of-page\b|load-of-program\b|at\s+(?:selection-screen|line-selection|user-command|pf\d)`;
const eventEnd = new RegExp(`^\\s*(?:${EVENT}|form\\b|class\\b|module\\b)`, 'i');
const indentBy = (end) => (cx) => cx.baseIndent + (end.test(cx.textAfter) ? 0 : cx.unit);
// As the SAP pretty printer: CATCH / CLEANUP one level in, the protected body two.
const tryIndent = (cx) =>
  cx.baseIndent +
  (/^\s*endtry\b/i.test(cx.textAfter)
    ? 0
    : /^\s*(?:catch|cleanup)\b/i.test(cx.textAfter)
      ? cx.unit
      : 2 * cx.unit);

// Nodes without a closing keyword of their own.
const OPEN_ENDED = /Branch$|^(?:EventBlock|SectionBlock)$/;

/** Fold range function of a node type: blocks to their closer, open-ended nodes to their end. */
function foldFor(type) {
  if (OPEN_ENDED.test(type.name)) return foldOpen;
  return type.name.endsWith('Block') ? foldBlock : undefined;
}

/** Indentation function of a node type. */
function indentFor(type) {
  const name = type.name;
  if (name === 'TryBlock') return tryIndent;
  if (name === 'EventBlock') return indentBy(eventEnd);
  if (name === 'SectionBlock') return indentBy(sectionEnd);
  if (name.endsWith('Branch')) return indentBy(branchEnd);
  if (name.endsWith('Block')) return indentBy(blockEnd);
  if (name === 'ParenGroup') return delimitedIndent({ closing: ')' });
  if (name === 'BracketGroup') return delimitedIndent({ closing: ']' });
  if (name === 'Statement') return (cx) => cx.baseIndent + cx.unit;
  return undefined;
}

// LRParser.configure copies the parser with Object.assign onto a new object, which V8 keeps in
// dictionary mode, and every parse step reads the parser's fields. A copy made inside a
// constructor stays in fast mode and parses about a third faster (measured 10.6 against 14.8 ms
// for 2000 lines). Only `language.parser` gets the copy: a consumer's own
// `abapLanguage.configure(...)` or `parser.configure(...)` works but takes the slower path.
function FastCopy(source) {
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
        BlockHeader: (node) => (closer(node.parent) ? node.firstChild : null)
      }),
      NodeProp.closedBy.add(closedBy),
      NodeProp.openedBy.add(openedBy)
    ]
  }),
  languageData: {
    // `"` comments work at any column (`*` only at column 1), so `"` is never auto-closed.
    commentTokens: { line: '"' },
    closeBrackets: { brackets: ['(', '[', '{', "'", '`'] },
    // SAP namespaces (/scwm/cl_x) and RAP names (%control) are one word.
    wordChars: '/%',
    indentOnInput: branchEnd
  }
});
language.parser = Reflect.construct(FastCopy, [language.parser], language.parser.constructor);

/** The ABAP language: syntax tree, highlighting, folding, indentation and keyword-pair matching. */
export const abapLanguage = language;

/** ABAP language support for a CodeMirror editor. */
export function abap() {
  return new LanguageSupport(abapLanguage);
}
