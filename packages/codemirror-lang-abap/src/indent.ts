// Indentation as the SAP pretty printer lays code out: one rule per node type, for the line that
// starts in a node of that type.
import { delimitedIndent, indentService, type TreeIndentContext } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { NodeType, SyntaxNode } from '@lezer/common';
import { EVENTS } from 'lezer-abap/words';

import { CLOSERS, holdsSql, isBlock, openBlock } from './blocks.ts';
import { kept } from './kept.ts';
import { isStatementNode } from './nodes.ts';
import { lastCode, nextOf } from './siblings.ts';

/** An indentation function, as indentNodeProp takes it. */
export type IndentRule = (cx: TreeIndentContext) => number | null;

// ENDIF, END-OF-DEFINITION, END OF ...: the closer node names as source words.
const CLOSING = [...CLOSERS]
  .map((name) => (name === 'END' ? String.raw`end\s+of` : name.replaceAll('_', '-')))
  .join('|');
const BRANCH = String.raw`else(?:if)?|catch|cleanup`;
const SECTION = String.raw`(?:public|protected|private)\s+section`;
// Report and dynpro events: the lezer-abap word list plus AT SELECTION-SCREEN / ... / PFnn,
// PROCESS BEFORE OUTPUT / AFTER INPUT / ON ..., and GET.
const EVENT = String.raw`${EVENTS.join('|')}|at\s+(?:selection-screen|line-selection|user-command|pf\d\d?)|process\s+(?:before\s+output|after\s+input|on\s+(?:help-request|value-request))|get`;
const TOP_BLOCK = String.raw`form|class|interface|function|method|module|define|test-seam|test-injection|enhancement(?:-section)?`;

/**
 * The lines to reindent as they are typed: `)` / `]`, and one that a closer, branch, section, event
 * or block keyword starts, at each blank after the keyword (so a name such as `endif_flag` is never
 * reindented) and at its period. The words after the keyword may tell what it is: `CLASS c
 * DEFINITION`, `GET node.` Anchored at the end, so typing on after the period does not reindent.
 */
export const reindentOnInput = new RegExp(
  String.raw`^\s*(?:(?:${CLOSING}|${BRANCH}|when|${SECTION}|${EVENT}|${TOP_BLOCK})(?:\s[^.]*)?[\s.]|[)\]}])$`,
  'iu',
);

/** Where the text of the line starts: at its first character that is no blank. */
export const textStart = ({ pos, textAfter }: TreeIndentContext): number =>
  pos + textAfter.length - textAfter.trimStart().length;

/** Where the code of the line starts, or null if the line is blank or a comment. */
function codeStart(cx: TreeIndentContext): number | null {
  const start = textStart(cx);
  const isCode = /\S/u.test(cx.textAfter) && !cx.node.resolve(start, 1).type.isSkipped;
  return isCode ? start : null;
}

/**
 * Indentation of a line in `block` that `first`, a child of the block, starts (null: a line without
 * code): the closer, ELSE and ELSEIF below the block's first line, anything else one level in. The
 * body of a TRY goes two levels in, as CATCH and CLEANUP go one. Null: the line stays where it is.
 */
function indentIn(
  cx: TreeIndentContext,
  block: SyntaxNode,
  first: SyntaxNode | null,
): number | null {
  if (block.type.isTop) {
    return 0;
  }
  const outer = cx.baseIndentFor(block);
  if (first && (CLOSERS.has(first.name) || first.name.startsWith('Else'))) {
    return outer;
  }
  // The blanks of a line of native SQL may be part of a literal. Enter starts one without any.
  if (holdsSql(block) && cx.simulatedBreak === null) {
    return null;
  }
  const isTryBody = block.name === 'TryBlock' && !first?.name.endsWith('Branch');
  return outer + (isTryBody ? 2 : 1) * cx.unit;
}

/**
 * The innermost structure in `node`, a statement or a structure, that lacks its END OF, or null: a
 * structure with one is not the last part, as the OF stands behind it.
 */
function openStructure(node: SyntaxNode): SyntaxNode | null {
  const last = lastCode(node.lastChild);
  return last?.name === 'StructBlock' ? (openStructure(last) ?? last) : null;
}

/**
 * Indentation of a blank line or a comment, which goes on with the block still open before it. A
 * blank line continues a statement that lacks its period, or the structure it leaves open.
 */
function openLineIndent(cx: TreeIndentContext): number | null {
  const block = openBlock(cx.node, cx.pos);
  const last = lastCode(block.childBefore(cx.pos));
  if (last?.name !== 'Statement' || last.lastChild?.name === '.' || /\S/u.test(cx.textAfter)) {
    return indentIn(cx, block, null);
  }
  const struct = openStructure(last);
  return struct ? structIndent(cx, struct) : continuationIndent(cx, last);
}

/** Indentation of a line between the statements of a block. */
function blockIndent(cx: TreeIndentContext): number | null {
  const start = codeStart(cx);
  if (start === null) {
    return openLineIndent(cx);
  }
  // Without a node here the block ended unclosed before the line, which is in a block around it.
  const first = cx.node.childAfter(start);
  return first ? indentIn(cx, cx.node, first) : cx.continue();
}

// A parameter keyword alone on its line: the parameters below it go one level deeper.
const parameterKeyword =
  /^\s*(?:importing|exporting|changing|returning|receiving|raising|exceptions|tables|using)\s*$/iu;

// A blank line or a comment does not tell where the code goes on: a star comment is in column 1.
const noCode = /^(?:\*|\s*(?:"|$))/u;

/** The statement or block header that `node` is, or is in. */
function statementOf(node: SyntaxNode): SyntaxNode {
  while (!isStatementNode(node) && node.parent) {
    node = node.parent;
  }
  return node;
}

/**
 * The first token of each statement in `statement`, the last one first: `TYPES BEGIN OF s.` ...
 * `TYPES END OF s.` is one statement to the parser, but each period in it ends one.
 */
function readFirstTokens(statement: SyntaxNode): SyntaxNode[] {
  const tokens = [statement.firstChild!];
  statement.cursor().iterate((ref) => {
    const next = ref.name === '.' && nextOf(ref.node);
    if (next) {
      tokens.unshift(next);
    }
  });
  return tokens;
}

// By the start of the statement: reindenting asks for each line of a statement in the same state.
const firstTokens = new WeakMap<EditorState, Map<number, SyntaxNode[]>>();

/** The first token of the statement that goes on at the line, in `node`. */
function firstToken({ state, pos }: TreeIndentContext, node: SyntaxNode): SyntaxNode {
  const statement = statementOf(node);
  const tokens = kept(
    kept(firstTokens, state, () => new Map<number, SyntaxNode[]>()),
    statement.from,
    () => readFirstTokens(statement),
  );
  return tokens.find(({ from }) => from < pos)!;
}

/**
 * Indentation of a new continuation line: after the first line, the first item after a chain
 * colon (`DATA: a TYPE i,`) or one level in; after a later line, that line's indentation, one
 * level deeper below a parameter keyword (IMPORTING, RAISING, ...).
 */
function continuationIndent(cx: TreeIndentContext, node = cx.node): number {
  let previous = cx.lineAt(cx.pos - 1);
  while (noCode.test(previous.text)) {
    previous = cx.lineAt(previous.from - 1);
  }
  const first = firstToken(cx, node);
  if (previous.from > first.from) {
    return cx.lineIndent(previous.from) + (parameterKeyword.test(previous.text) ? cx.unit : 0);
  }
  let colon: SyntaxNode | null = first;
  while (colon && colon.name !== ':') {
    colon = nextOf(colon);
  }
  const item = colon && nextOf(colon);
  return item && item.from < cx.pos ? cx.column(item.from) : cx.baseIndentFor(first) + cx.unit;
}

/** Whether the line starts a statement in the structure: `TYPES BEGIN OF s.` | `TYPES a ...`. */
const afterPeriod = (cx: TreeIndentContext, struct = cx.node): boolean =>
  lastCode(struct.childBefore(cx.pos))?.name === '.';

/**
 * `BEGIN OF` structures: components one level in from BEGIN, END OF under BEGIN. With periods in
 * between each statement starts where the first one does, but an INCLUDE TYPE is a component.
 */
function structIndent(cx: TreeIndentContext, struct = cx.node): number {
  const startsStatement = afterPeriod(cx, struct);
  if (startsStatement && !/^\s*include\s/iu.test(cx.textAfter)) {
    return cx.lineIndent(statementOf(struct).from);
  }
  const start = codeStart(cx);
  const child = start === null ? null : struct.childAfter(start);
  if (child && CLOSERS.has(child.name)) {
    return cx.column(struct.from);
  }
  const isComponent = startsStatement || firstToken(cx, struct).from <= struct.from;
  return isComponent ? cx.column(struct.from) + cx.unit : continuationIndent(cx, struct);
}

/** Columns of the blanks before the first character of a line's text. */
const leading = (cx: TreeIndentContext, text: string): number =>
  cx.countColumn(text, text.search(/\S/u));

/** A line just begun: blank, or with a closer alone on it that reindentOnInput moves as it is typed. */
const newLine = /^\s*(?:end\s+of\s|[)\]}])?$/iu;

/**
 * `rule` for a new line (Enter, or a line just begun) and the parts of a structure. Any other line
 * in a statement keeps its offset to the statement's first line and moves with it, as with the SAP
 * pretty printer, unless it is left of that line.
 */
const keepingOffset =
  (rule: IndentRule): IndentRule =>
  (cx) => {
    const isNew = cx.pos !== cx.state.doc.lineAt(cx.pos).from || newLine.test(cx.textAfter);
    if (isNew || afterPeriod(cx)) {
      return rule(cx);
    }
    const { from } = firstToken(cx, cx.node);
    const offset = leading(cx, cx.textAfter) - leading(cx, cx.lineAt(from).text);
    return offset < 0 ? rule(cx) : cx.lineIndent(from) + offset;
  };

/** The nodes inside a statement, whose lines continue it. */
const inStatement = new Map<string, IndentRule>([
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

function ruleFor(type: NodeType): IndentRule | undefined {
  const group = inStatement.get(type.name);
  if (group) {
    return keepingOffset(group);
  }
  return isBlock(type) ? blockIndent : undefined;
}

/** The indentation rule of a node type, for the types that have one. */
export function indentFor(type: NodeType): IndentRule | undefined {
  const rule = ruleFor(type);
  return rule && starSafe(rule);
}

/**
 * Keeps star comments where they are: a `*` in column 1 starts a comment, and only there. Any other
 * line gets the syntax tree's indentation. So does a `*` that Enter moves to a line of its own
 * (`lv = 2 |* 3.`): it is an operator, and the new line a continuation.
 */
export const starComments = indentService.of((cx, pos) =>
  cx.textAfterPos(pos).startsWith('*') && cx.state.doc.lineAt(pos).from === pos ? 0 : undefined,
);
