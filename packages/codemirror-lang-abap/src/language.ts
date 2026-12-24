import {
  bracketMatchingHandle,
  delimitedIndent,
  foldNodeProp,
  indentNodeProp,
  indentService,
  LRLanguage,
  type TreeIndentContext,
} from '@codemirror/language';
import type { EditorState, Text } from '@codemirror/state';
import { NodeProp, type NodeType, type SyntaxNode, type Tree } from '@lezer/common';
import type { LRParser } from '@lezer/lr';
import { parser } from 'lezer-abap';
import { EVENTS } from 'lezer-abap/words';

import { fastCopyParser, isStatementNode } from './nodes.ts';
import { meaningful, nextOf, prevOf } from './siblings.ts';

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
export function closer(node: SyntaxNode): SyntaxNode | null {
  // The closer may have a pragma or comment before or after its period: `ENDIF ##NEEDED.`.
  let last = meaningful(node.lastChild, false);
  if (last?.name === '.') {
    last = prevOf(last);
  }
  return last && CLOSERS.has(last.name) ? last : null;
}

/** A range to fold, as foldNodeProp functions return it. */
interface FoldRange {
  from: number;
  to: number;
}

// Fold ranges of blocks, relative to the block start, by the block's own tree. foldable() asks
// every block around a line; the same tree spans the same text, also after an edit elsewhere.
const folds = new WeakMap<Tree, FoldRange>();

// Blocks fold from the end of their first line (multi-line headers too) to the closing keyword.
// (foldable() drops ranges that end on that line: a block on one line does not fold.)
function foldBlock(node: SyntaxNode, state: EditorState): FoldRange | null {
  const tree = node.tree;
  const kept = tree && folds.get(tree);
  // Stryker disable next-line ConditionalExpression: a cache, reading again gives the same.
  if (kept) {
    return { from: node.from + kept.from, to: node.from + kept.to };
  }
  const close = closer(node);
  if (!close) {
    return null;
  }
  const range = { from: state.doc.lineAt(node.from).to, to: close.from };
  // Only a first line that ends inside the block is the same wherever the block is.
  // Stryker disable next-line all: a cache; foldable() drops the ranges this leaves out.
  if (tree && range.from < range.to) {
    folds.set(tree, { from: range.from - node.from, to: range.to - node.from });
  }
  return range;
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
// Report and dynpro events: the lezer-abap word list plus AT SELECTION-SCREEN / ... / PFnn,
// PROCESS BEFORE OUTPUT / AFTER INPUT / ON ..., and GET.
const EVENT = String.raw`${EVENTS.join('|')}|at\s+(?:selection-screen|line-selection|user-command|pf\d\d?)|process\s+(?:before\s+output|after\s+input|on\s+(?:help-request|value-request))|get`;
const TOP_BLOCK = String.raw`form|class|interface|function|module|define|test-seam|test-injection|enhancement(?:-section)?`;
// A keyword ends at a blank, a period or the line end: `cleanup( )`, `endif-x` and `when_x` are names.
const WORD_END = String.raw`(?=[\s.]|$)`;
const blockEnd = new RegExp(`^\\s*(?:${CLOSING}|${BRANCH})${WORD_END}`, 'iu');
const branchEnd = new RegExp(`^\\s*(?:${CLOSING}|${BRANCH}|when)${WORD_END}`, 'iu');
const sectionEnd = new RegExp(`^\\s*(?:${SECTION}|endclass)${WORD_END}`, 'iu');
const eventEnd = new RegExp(`^\\s*(?:${EVENT}|${TOP_BLOCK})${WORD_END}`, 'iu');
// Lines to reindent as they are typed: a closer, branch, section or event keyword alone on its line
// once the blank or period after it is typed (so a name such as `endif_flag` is never reindented),
// or `)` / `]`. Anchored at the end, so typing on after the keyword does not reindent again.
const reindentOnInput = new RegExp(
  `^\\s*(?:(?:${CLOSING}|${BRANCH}|when|${SECTION}|${EVENT}|${TOP_BLOCK})[\\s.]|[)\\]])$`,
  'iu',
);
/** An indentation function, as indentNodeProp takes it. */
type IndentRule = (cx: TreeIndentContext) => number | null;

// A contextual keyword can also be the name on the left of an assignment.
function startsBoundary(cx: TreeIndentContext, end: RegExp): boolean {
  if (!end.test(cx.textAfter)) {
    return false;
  }
  const start = cx.pos + cx.textAfter.length - cx.textAfter.trimStart().length;
  const name = cx.node.resolve(start, 1).name;
  return name !== 'Identifier' && name !== 'CATCH_SYSTEM_EXCEPTIONS';
}

const blockIndent: IndentRule = (cx) =>
  cx.baseIndent + (startsBoundary(cx, blockEnd) ? 0 : cx.unit);
// As the SAP pretty printer: CATCH / CLEANUP one level in, the protected body two.
function tryIndent(cx: TreeIndentContext): number {
  if (startsBoundary(cx, /^\s*endtry(?=[\s.]|$)/iu)) {
    return cx.baseIndent;
  }
  if (startsBoundary(cx, /^\s*(?:catch|cleanup)(?=[\s.]|$)/iu)) {
    return cx.baseIndent + cx.unit;
  }
  return cx.baseIndent + 2 * cx.unit;
}

/** Whether a node has no closing keyword of its own: a branch, a report event or a section. */
export const openEnded = (name: string): boolean =>
  name.endsWith('Branch') || name === 'EventBlock' || name === 'SectionBlock';

/** The text that ends an open-ended node: the next branch, section or event, or a closer. */
function endOf(name: string): RegExp {
  if (name === 'EventBlock') {
    return eventEnd;
  }
  return name === 'SectionBlock' ? sectionEnd : branchEnd;
}

/**
 * Indentation of a line after an open-ended child (WHEN branch, class section, report event)
 * that the line does not end: the child's body goes on there, though the child's node stops at
 * its last statement. Null when no such child comes before the line.
 */
function openChildIndent(cx: TreeIndentContext): number | null {
  const child = meaningful(cx.node.childBefore(cx.pos), false);
  if (!child || !openEnded(child.name) || startsBoundary(cx, endOf(child.name))) {
    return null;
  }
  return cx.lineIndent(child.from) + cx.unit;
}

/** `rule`, unless the line continues an open-ended child (openChildIndent). */
const continuingChild =
  (rule: IndentRule): IndentRule =>
  (cx) =>
    unfinishedIndent(cx) ?? openChildIndent(cx) ?? rule(cx);

/**
 * Indentation of a new line after a statement still missing its period: a continuation line.
 * (The statement node ends at its last token, so the line is not inside it.)
 */
function unfinishedIndent(cx: TreeIndentContext): number | null {
  // A comment or pragma may end the line after the statement.
  let child = meaningful(cx.node.childBefore(cx.pos), false);
  // The statement may be the last one of a branch, section or event before the line.
  while (child && openEnded(child.name)) {
    child = child.lastChild;
  }
  if (child?.name !== 'Statement' || child.lastChild?.name === '.') {
    return null;
  }
  return /\S/u.test(cx.textAfter) ? null : continuationIndent(cx, child);
}

/** Columns of the leading whitespace of a line's text. */
const leading = (cx: TreeIndentContext, text: string): number =>
  cx.countColumn(text, text.search(/\S|$/u));

/** The statement or block header a line goes on, when it started on an earlier line. */
function continuedStatement(cx: TreeIndentContext): SyntaxNode | null {
  for (let node: SyntaxNode | null = cx.node.resolveInner(cx.pos, -1); node; node = node.parent) {
    if (isStatementNode(node)) {
      return node.from < cx.pos ? node : null;
    }
  }
  return null;
}

/** Whether the last token before the line, comments and pragmas aside, is a period. */
function afterPeriod(cx: TreeIndentContext): boolean {
  const before = cx.node.resolveInner(cx.pos, -1).childBefore(cx.pos);
  return meaningful(before, false)?.name === '.';
}

/**
 * `rule`, unless the line continues a statement and is not left of the statement's first line: as
 * with the SAP pretty printer, such a line keeps its offset to the first line and moves with it.
 */
const keepingOffset =
  (rule: IndentRule): IndentRule =>
  (cx) => {
    const statement = continuedStatement(cx);
    if (!statement) {
      return rule(cx);
    }
    // `TYPES BEGIN OF s.` ... `TYPES END OF s.` parses as one statement: each part starts at its
    // first line's indentation, but an INCLUDE TYPE is a component of the structure.
    if (afterPeriod(cx)) {
      return /^\s*include\s/iu.test(cx.textAfter) ? rule(cx) : cx.lineIndent(statement.from);
    }
    // A new line (Enter, or a blank line) has no offset to keep.
    const typed = cx.pos !== cx.state.doc.lineAt(cx.pos).from || !/\S/u.test(cx.textAfter);
    const offset = leading(cx, cx.textAfter) - leading(cx, cx.lineAt(statement.from).text);
    return typed || offset < 0 ? rule(cx) : cx.lineIndent(statement.from) + offset;
  };

// A parameter keyword alone on its line: the parameters below it go one level deeper.
const parameterKeyword =
  /^\s*(?:importing|exporting|changing|returning|receiving|raising|exceptions|tables|using)\s*$/iu;

/**
 * Indentation of a new continuation line: after the first line, the first item after a chain
 * colon (`DATA: a TYPE i,`) or one level in; after a later line, that line's indentation, one
 * level deeper below a parameter keyword (IMPORTING, RAISING, ...).
 */
function continuationIndent(cx: TreeIndentContext, statement = cx.node): number {
  const previous = cx.lineAt(cx.pos - 1, -1);
  if (previous.from > statement.from) {
    const deeper = parameterKeyword.test(previous.text) ? cx.unit : 0;
    return cx.lineIndent(previous.from, -1) + deeper;
  }
  const colon = statement.getChild(':');
  const item = colon && nextOf(colon);
  if (item && item.from < cx.pos && cx.state.doc.lineAt(item.from).from === previous.from) {
    return cx.column(item.from, -1);
  }
  return cx.baseIndentFor(statement) + cx.unit;
}

// `BEGIN OF` structures: components one level in from BEGIN, END OF under BEGIN.
function structIndent(cx: TreeIndentContext): number {
  return cx.column(cx.node.from) + (startsBoundary(cx, blockEnd) ? 0 : cx.unit);
}

/** Fold range function of a node type: blocks to their closer, open-ended nodes to their end. */
function foldFor(type: NodeType): typeof foldBlock | undefined {
  if (openEnded(type.name)) {
    return foldOpen;
  }
  // A multi-line `VALUE #( ... )` or argument list folds inside its brackets.
  if (type.name === 'ParenGroup') {
    return foldGroup;
  }
  // Stryker disable next-line StringLiteral: foldBlock folds nothing without a closing keyword.
  return type.name.endsWith('Block') ? foldBlock : undefined;
}

// A macro body is a run of tokens, not statements: its blocks nest by the first word of each line,
// as the pretty printer lays them out (CASE and TRY bodies two levels in).
// shortcut: one block keyword per line counts; `IF a. b = 1. ENDIF.` on one line nests wrongly.
const macroDepth = new Map<string, number>([
  ['if', 1],
  ['loop', 1],
  ['do', 1],
  ['while', 1],
  ['case', 2],
  ['try', 2],
  ['endif', -1],
  ['endloop', -1],
  ['endat', -1],
  ['endselect', -1],
  ['enddo', -1],
  ['endwhile', -1],
  ['endcase', -2],
  ['endtry', -2],
  ['else', 0],
  ['elseif', 0],
  ['when', 0],
  ['catch', 0],
  ['cleanup', 0],
]);

function macroKeyword(text: string) {
  return /^\s*([a-z]+)(?=[\s.]|$)/iu.exec(text)?.[1]?.toLowerCase();
}

/** The nesting a macro body line's first word opens (> 0), closes (< 0) or branches (0). */
function macroWord(text: string): number | undefined {
  const key = macroKeyword(text);
  if (!key) {
    return undefined;
  }

  if (key === 'at') {
    // At top level the parser reads control breaks as statements, assignments
    // start with an identifier, and report events have their own block.
    const statement = parser.parse(text).topNode.firstChild;
    const controlBreak =
      statement?.name === 'Statement' && statement.firstChild?.name === 'Keyword';
    return controlBreak && !nextOf(statement) ? 1 : undefined;
  }

  if (key === 'select') {
    const block = parser.parse(text).topNode.firstChild;
    const complete = block?.firstChild?.lastChild?.name === '.';
    return block?.name === 'SelectBlock' && complete ? 1 : undefined;
  }

  return macroDepth.get(key);
}

/** The macro tree distinguishes the terminating period from dots in comments and literals. */
function selectHeaderEnd(macro: SyntaxNode, from: number): number {
  for (let token = macro.childAfter(from); token; token = token.nextSibling) {
    if (token.name === '.') {
      return token.to;
    }
    if (token.name === 'END_OF_DEFINITION') {
      return token.from;
    }
  }
  return macro.to;
}

// The nesting depth before each line of a macro body, by document and the body's first line
// number: only the text decides it, so a document keeps its depths (reindenting a body asks for
// every line, which counting from the body's start each time made quadratic).
const macroDepths = new WeakMap<Text, Map<number, number[]>>();

/** The nesting depth before line `lineNo` of the macro body that starts at line `first`. */
function depthBefore(doc: Text, first: number, lineNo: number, macro: SyntaxNode): number {
  let bodies = macroDepths.get(doc);
  if (!bodies) {
    macroDepths.set(doc, (bodies = new Map()));
  }
  let depths = bodies.get(first);
  if (!depths) {
    bodies.set(first, (depths = [0]));
  }
  for (let depth = depths.at(-1) ?? 0; depths.length <= lineNo - first;) {
    const line = doc.line(first + depths.length - 1);
    let text = line.text;
    if (macroKeyword(text) === 'select') {
      const end = selectHeaderEnd(macro, line.from);
      const last = doc.lineAt(end).number;
      // Apply the loop depth once, after all the header's continuation lines.
      for (let n = line.number; n < last; n++) {
        depths.push(depth);
      }
      text = doc.sliceString(line.from, end);
    }
    depth = Math.max(0, depth + (macroWord(text) ?? 0));
    depths.push(depth);
  }
  return depths[lineNo - first] ?? 0;
}

// DEFINE: the body one level in, nested by the blocks its lines open; END-OF-DEFINITION under DEFINE.
function macroIndent(cx: TreeIndentContext): number {
  const base = cx.baseIndent;
  if (/^\s*end-of-definition(?=[\s.]|$)/iu.test(cx.textAfter)) {
    return base;
  }
  const { doc } = cx.state;
  const first = doc.lineAt(cx.node.from).number + 1;
  const line = doc.lineAt(cx.pos);
  let depth = 0;
  if (line.number >= first) {
    depth = depthBefore(doc, first, line.number, cx.node);
    // Enter inside a line: the text before the break is a line of its own.
    const before = macroWord(line.text.slice(0, cx.pos - line.from)) ?? 0;
    if (cx.pos > line.from) {
      depth = Math.max(0, depth + before);
    }
  }
  const own = macroWord(cx.textAfter);
  // A closer sits at its opener's level, a branch one level out.
  const back = own === 0 ? 1 : Math.max(0, -(own ?? 0));
  return base + cx.unit * (1 + Math.max(0, depth - back));
}

// Nodes whose lines continue a statement.
const groupIndent = new Map<string, IndentRule>([
  ['Statement', continuationIndent],
  ['BlockHeader', continuationIndent],
  ['StructBlock', structIndent],
  ['ParenGroup', delimitedIndent({ closing: ')' })],
  ['BracketGroup', delimitedIndent({ closing: ']' })],
  ['Interpolation', delimitedIndent({ closing: '}' })],
]);

/**
 * `rule`, but never column 1 for a line that starts with `*`: there the `*` would start a comment
 * (`x = 2` / `* 3.` would lose its factor). Lines that are star comments never get here.
 */
const starSafe =
  (rule: IndentRule): IndentRule =>
  (cx) => {
    const indent = rule(cx);
    return indent === 0 && /^\s*\*/u.test(cx.textAfter) ? cx.unit : indent;
  };

/** Indentation function of a node type. */
function indentFor(type: NodeType): IndentRule | undefined {
  const rule = baseIndentFor(type);
  return rule && starSafe(rule);
}

function baseIndentFor(type: NodeType): IndentRule | undefined {
  const name = type.name;
  const group = groupIndent.get(name);
  if (group) {
    return keepingOffset(group);
  }
  if (type.isTop) {
    return continuingChild(() => 0);
  }
  if (name === 'TryBlock') {
    return continuingChild(tryIndent);
  }
  if (name === 'DefineBlock') {
    return macroIndent;
  }
  return name.endsWith('Block') ? continuingChild(blockIndent) : undefined;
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
(language as { parser: LRParser }).parser = fastCopyParser(language.parser);

/**
 * The ABAP CodeMirror `LRLanguage` (syntax tree, highlighting, folding, indentation, and
 * keyword-pair matching). Pass `abap()` to an editor for full language support including completion.
 */
export const abapLanguage: LRLanguage = language;

// A `*` in column 1 starts a comment, and only there: such a line keeps no indentation. Any other
// line falls through (undefined) to the syntax tree's indentation. So does a `*` that Enter moves
// off a line of code (`lv = 2 |* 3.`): it is an operator there, and the new line is a continuation.
export const starComments = indentService.of((cx, pos) => {
  if (!cx.textAfterPos(pos).startsWith('*')) {
    return undefined;
  }
  const line = cx.state.doc.lineAt(pos);
  return pos === cx.simulatedBreak && /\S/u.test(cx.state.sliceDoc(line.from, pos)) ? undefined : 0;
});

// The closer of each opening keyword: END + the keyword (IF: ENDIF, TEST-SEAM: END-TEST-SEAM),
// but for the two that do not follow the pattern.
export const closerOf = new Map(
  parser.nodeSet.types.flatMap((t) => {
    const close = [`END${t.name}`, `END_${t.name}`].find((name) => CLOSERS.has(name));
    return close ? [[t.name, close] as const] : [];
  }),
);
closerOf.set('DEFINE', 'END_OF_DEFINITION');
closerOf.set('CATCH_SYSTEM_EXCEPTIONS', 'ENDCATCH');
