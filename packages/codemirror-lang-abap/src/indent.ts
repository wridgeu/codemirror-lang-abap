// Indentation as the SAP pretty printer lays code out: one rule per node type, for the line that
// starts in a node of that type.
import { delimitedIndent, indentService, type TreeIndentContext } from '@codemirror/language';
import type { NodeType, SyntaxNode } from '@lezer/common';
import { EVENTS } from 'lezer-abap/words';

import { CLOSERS, openEnded } from './blocks.ts';
import { isStatementNode } from './nodes.ts';
import { meaningful, nextOf } from './siblings.ts';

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
const TOP_BLOCK = String.raw`form|class|interface|function|module|define|test-seam|test-injection|enhancement(?:-section)?`;

/**
 * Matches the text of a line that starts with one of `words`. A keyword ends at a blank, a period
 * or the line end: `cleanup( )`, `endif-x` and `when_x` are names, and FORMAT is no FORM.
 */
const startingWith = (words: string): RegExp =>
  new RegExp(String.raw`^\s*(?:${words})(?=[\s.]|$)`, 'iu');

const blockEnd = startingWith(`${CLOSING}|${BRANCH}`);
const branchEnd = startingWith(`${CLOSING}|${BRANCH}|when`);
const sectionEnd = startingWith(`${SECTION}|endclass`);
const eventEnd = startingWith(`${EVENT}|${TOP_BLOCK}`);
const tryEnd = startingWith('endtry');
const handler = startingWith('catch|cleanup');
const include = startingWith('include');

/**
 * The lines to reindent as they are typed: a closer, branch, section or event keyword alone on its
 * line once the blank or period after it is typed (so a name such as `endif_flag` is never
 * reindented), or `)` / `]`. Anchored at the end, so typing on after it does not reindent again.
 */
export const reindentOnInput = new RegExp(
  String.raw`^\s*(?:(?:${CLOSING}|${BRANCH}|when|${SECTION}|${EVENT}|${TOP_BLOCK})[\s.]|[)\]])$`,
  'iu',
);

/** Where the text of the line starts: at its first character that is no blank. */
export const textStart = ({ pos, textAfter }: TreeIndentContext): number =>
  pos + textAfter.length - textAfter.trimStart().length;

// A contextual keyword can also be the name on the left of an assignment, and CATCH
// SYSTEM-EXCEPTIONS opens a block of its own.
function startsBoundary(cx: TreeIndentContext, end: RegExp): boolean {
  if (!end.test(cx.textAfter)) {
    return false;
  }
  const { name } = cx.node.resolve(textStart(cx), 1);
  return name !== 'Identifier' && name !== 'CATCH_SYSTEM_EXCEPTIONS';
}

const blockIndent: IndentRule = (cx) =>
  cx.baseIndent + (startsBoundary(cx, blockEnd) ? 0 : cx.unit);

/** CATCH and CLEANUP one level in, the protected body and theirs two. */
function tryIndent(cx: TreeIndentContext): number {
  if (startsBoundary(cx, tryEnd)) {
    return cx.baseIndent;
  }
  return cx.baseIndent + (startsBoundary(cx, handler) ? 1 : 2) * cx.unit;
}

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

/**
 * Indentation of a new line after a statement still missing its period: a continuation line.
 * (The statement node ends at its last token, so the line is not inside it.)
 */
function unfinishedIndent(cx: TreeIndentContext): number | null {
  if (/\S/u.test(cx.textAfter)) {
    return null;
  }
  // A comment or pragma may end the line after the statement.
  let child = meaningful(cx.node.childBefore(cx.pos), false);
  // The statement may be the last one of a branch, section or event before the line.
  while (child && openEnded(child.name)) {
    child = child.lastChild;
  }
  if (child?.name !== 'Statement' || child.lastChild?.name === '.') {
    return null;
  }
  return continuationIndent(cx, child);
}

/**
 * `rule`, unless the line goes on with what comes before it in the block, or belongs to a block
 * around it: while `cx.node` is unclosed, the closer of an outer block may come next (`IF a.` |
 * `LOOP AT t.` | `ENDIF.`).
 */
const continuingChild =
  (rule: IndentRule): IndentRule =>
  (cx) => {
    if (cx.node.to <= textStart(cx) && startsBoundary(cx, branchEnd)) {
      return cx.continue();
    }
    return unfinishedIndent(cx) ?? openChildIndent(cx) ?? rule(cx);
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
  const previous = cx.lineAt(cx.pos - 1);
  if (previous.from > statement.from) {
    return cx.lineIndent(previous.from) + (parameterKeyword.test(previous.text) ? cx.unit : 0);
  }
  const colon = statement.getChild(':');
  const item = colon && nextOf(colon);
  return item && item.from < cx.pos ? cx.column(item.from) : cx.baseIndentFor(statement) + cx.unit;
}

/** The statement or block header that `node` is, or is in. */
function statementOf(node: SyntaxNode): SyntaxNode {
  while (!isStatementNode(node) && node.parent) {
    node = node.parent;
  }
  return node;
}

/** Whether the line starts a part of its own in a structure: `TYPES BEGIN OF s.` | `TYPES a ...`. */
function afterPeriod(cx: TreeIndentContext): boolean {
  let last = cx.node.childBefore(cx.pos);
  // Past comments and pragmas, and the error node an unfinished structure ends with.
  while (last?.type.isSkipped) {
    last = last.prevSibling;
  }
  return last?.name === '.';
}

/**
 * `BEGIN OF` structures: components one level in from BEGIN, END OF under BEGIN. With periods in
 * between (`TYPES BEGIN OF s.` ... `TYPES END OF s.` is one statement to the parser) each part
 * starts where the first one does, but an INCLUDE TYPE is a component.
 */
function structIndent(cx: TreeIndentContext): number {
  if (afterPeriod(cx) && !include.test(cx.textAfter)) {
    return cx.lineIndent(statementOf(cx.node).from);
  }
  return cx.column(cx.node.from) + (startsBoundary(cx, blockEnd) ? 0 : cx.unit);
}

/** Columns of the blanks before the first character of a line's text. */
const leading = (cx: TreeIndentContext, text: string): number =>
  cx.countColumn(text, text.search(/\S/u));

/**
 * `rule` for a new line (Enter, or a blank line) and the parts of a structure. Any other line in a
 * statement keeps its offset to the statement's first line and moves with it, as with the SAP
 * pretty printer, unless it is left of that line.
 */
const keepingOffset =
  (rule: IndentRule): IndentRule =>
  (cx) => {
    const isNew = cx.pos !== cx.state.doc.lineAt(cx.pos).from || !/\S/u.test(cx.textAfter);
    if (isNew || afterPeriod(cx)) {
      return rule(cx);
    }
    const { from } = statementOf(cx.node);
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
  if (type.isTop) {
    return continuingChild(() => 0);
  }
  if (type.name === 'TryBlock') {
    return continuingChild(tryIndent);
  }
  return /(?:Block|Branch)$/u.test(type.name) ? continuingChild(blockIndent) : undefined;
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
