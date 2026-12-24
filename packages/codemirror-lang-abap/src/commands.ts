import {
  ensureSyntaxTree,
  getIndentation,
  IndentContext,
  indentString,
  syntaxTree,
} from '@codemirror/language';
import {
  EditorSelection,
  type EditorState,
  type Line,
  type SelectionRange,
  Text,
} from '@codemirror/state';
import type { Command } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';

import { abapLanguage, closer, closerOf, openEnded } from './language.ts';

/**
 * Whether a closer of the given name follows the block as an error node of the parse: a closer
 * that a broken statement between kept from closing it (and that errors sit beside the block or
 * one of its ancestors).
 */
function strayCloser(block: SyntaxNode, name: string): boolean {
  for (let node: SyntaxNode | null = block; node; node = node.parent) {
    for (let next = node.nextSibling; next; next = next.nextSibling) {
      if (next.type.isError && next.getChild(name)) {
        return true;
      }
    }
  }
  return false;
}

/** The opening statement, ended by its period, that ends at `pos`, or null. */
function headerAt(tree: Tree, pos: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node;) {
    if (node.name === 'BlockHeader') {
      return node.to === pos && node.lastChild?.name === '.' ? node : null;
    }
    node = node.parent;
  }
  return null;
}

/** The block whose opening statement ends at `pos`, when nothing closes it: its header and closer. */
function unclosedBlock(tree: Tree, pos: number): { header: SyntaxNode; close: string } | null {
  const header = headerAt(tree, pos);
  const close = header?.firstChild && closerOf.get(header.firstChild.name);
  // A branch (CATCH, WHEN, ELSE) ends with its block's closer, not one of its own.
  if (!header?.parent || !close || openEnded(header.parent.name) || closer(header.parent)) {
    return null;
  }
  return strayCloser(header.parent, close) ? null : { header, close };
}

/** End of the code before `pos` on its line: past blanks, and comments and pragmas after code. */
function codeEndBefore(state: EditorState, tree: Tree, line: Line, end: number): number {
  for (
    let node = tree.resolveInner(end, -1);
    node.from > line.from;
    node = tree.resolveInner(end, -1)
  ) {
    if (node.name !== 'LineComment' && node.name !== 'Pragma') {
      break;
    }
    end = line.from + state.sliceDoc(line.from, node.from).trimEnd().length;
  }
  return end;
}

/** The change Enter makes at the end of an unclosed block's opening statement, or null. */
function closeBlock(state: EditorState, tree: Tree, range: SelectionRange) {
  const line = state.doc.lineAt(range.head);
  // A comment or pragma after the opening statement stays on its line.
  const pos = line.from + state.sliceDoc(line.from, range.head).trimEnd().length;
  const end = codeEndBefore(state, tree, line, pos);
  const block = abapLanguage.isActiveAt(state, end) ? unclosedBlock(tree, end) : null;
  if (!block) {
    return null;
  }
  const close = closingLine(state, block.header, block.close);
  const cx = new IndentContext(state, { simulateBreak: pos, simulateDoubleBreak: true });
  const inner = indentString(state, getIndentation(cx, pos) ?? 0);
  return {
    range: EditorSelection.cursor(pos + 1 + inner.length),
    // Lines, not `\n`: a string insert splits at the configured line separator only.
    changes: { from: pos, to: line.to, insert: Text.of(['', inner, close]) },
  };
}

/** Preserve the header's literal indentation and match an all-lowercase opener. */
function closingLine(state: EditorState, header: SyntaxNode, closerName: string) {
  const opener = state.sliceDoc(header.from, header.firstChild?.to);
  const word = closerName.replaceAll('_', '-');
  const head = state.doc.lineAt(header.from).text;
  const outer = head.slice(0, head.search(/\S|$/u));
  return `${outer}${opener === opener.toLowerCase() ? word.toLowerCase() : word}.`;
}

// Milliseconds an editor command may spend waiting for a parse.
const COMMAND_PARSE_BUDGET = 50;

/** Publish any parse progress to language and indentation queries without changing the view. */
function parsedState(state: EditorState, through: number): EditorState | null {
  const tree = ensureSyntaxTree(state, through, COMMAND_PARSE_BUDGET);
  if (!tree) {
    return null;
  }

  return tree === syntaxTree(state) ? state : state.update({}).state;
}

/** Whether Enter at `range` could be at the end of a period-ended opening statement. */
function mayCloseBlock(state: EditorState, range: SelectionRange): boolean {
  if (!range.empty) {
    return false;
  }
  const line = state.doc.lineAt(range.head);
  if (
    /\S/u.test(state.sliceDoc(range.head, line.to)) ||
    !state.sliceDoc(line.from, range.head).includes('.')
  ) {
    return false;
  }
  const local = ensureSyntaxTree(state, range.head, 5);
  if (!local) {
    return true;
  }
  const pos = line.from + state.sliceDoc(line.from, range.head).trimEnd().length;
  const header = headerAt(local, codeEndBefore(state, local, line, pos));
  return (
    !!header?.firstChild &&
    !!header.parent &&
    closerOf.has(header.firstChild.name) &&
    !openEnded(header.parent.name)
  );
}

/**
 * Enter at the end of a block's opening statement that nothing closes yet (`IF a.`): opens an
 * indented line and adds the closing statement (`ENDIF.`) below it. Otherwise it does nothing,
 * and the next Enter binding runs.
 */
export const insertNewlineCloseBlock: Command = (view) => {
  const { state } = view;
  if (state.readOnly || !state.selection.ranges.every((range) => mayCloseBlock(state, range))) {
    return false;
  }
  // Decline when multiple cursors share the same header line to avoid duplicate closers.
  if (state.selection.ranges.length > 1) {
    const seen = new Set<number>();
    for (const range of state.selection.ranges) {
      const lineFrom = state.doc.lineAt(range.head).from;
      if (seen.has(lineFrom)) {
        return false;
      }
      seen.add(lineFrom);
    }
  }
  // Only the whole document's tree tells that nothing closes the block: the closer may lie past
  // what the editor has parsed. Without it in time, Enter only breaks the line.
  const parsed = parsedState(state, state.doc.length);
  if (!parsed) {
    return false;
  }

  const tree = syntaxTree(parsed);
  let all = true;
  const spec = state.changeByRange((range) => {
    const change = closeBlock(parsed, tree, range);
    all &&= change !== null;
    return change ?? { range };
  });
  if (!all) {
    return false;
  }
  view.dispatch(state.update(spec, { scrollIntoView: true, userEvent: 'input' }));
  return true;
};

/** The lines the selection covers, blank ones aside. */
function selectedLines(state: EditorState): Line[] {
  const lines: Line[] = [];
  for (const range of state.selection.ranges) {
    // A selection ending at a line start leaves that line out.
    const end = range.empty ? range.to : range.to - 1;
    for (let pos = range.from; pos <= end;) {
      const line = state.doc.lineAt(pos);
      if (lines.at(-1)?.from !== line.from && /\S/u.test(line.text)) {
        lines.push(line);
      }
      pos = line.to + 1;
    }
  }
  return lines;
}

/** Whether ABAP is the language at the start of a line: a `*` there is an ABAP comment. */
function abapLine(state: EditorState, line: Line): boolean {
  const start = line.to - line.text.trimStart().length;
  if (!abapLanguage.isActiveAt(state, start, 1)) {
    return false;
  }

  // Without an overlay both SQL dialects still report ABAP as their active language.
  const node = syntaxTree(state).resolve(start, 1);
  if (node.name === 'SqlScript') {
    return false;
  }

  if (node.name === 'LineComment' && !isStarred(line)) {
    return true;
  }

  const exec = node.matchContext(['ExecSqlBlock']);
  return !exec || node.name === 'ENDEXEC' || node.name === 'BlockHeader';
}

/**
 * Toggle column-one stars. Defer to the language binding for ABAP quote comments and
 * mounted SQL, except when the selection changes a SQL block delimiter.
 */
export const toggleStarComment: Command = (view) => {
  const { state } = view;
  if (state.readOnly) {
    return false;
  }

  const lines = selectedLines(state);
  const last = lines.at(-1);
  if (!last) {
    return false;
  }

  const parsed = parsedState(state, last.to);
  // On timeout adding a prefix is reversible. Removing one requires knowing its language.
  if (!parsed && lines.every(isQuoteComment)) {
    return false;
  }
  const edit = parsed ? starCommentEdit(parsed, lines) : addPrefix(lines);
  if (!edit) {
    // Consume ambiguous edits so the fallback cannot insert an ABAP quote in SQL.
    return (
      !parsed ||
      lines.some((line) => !abapLine(parsed, line) && abapLanguage.isActiveAt(parsed, line.from, 1))
    );
  }

  view.dispatch(state.update(edit, { scrollIntoView: true }));
  return true;
};

function isQuoteComment(line: Line): boolean {
  return line.text.trimStart().startsWith('"');
}

function isStarred(line: Line): boolean {
  return line.text.startsWith('*');
}

function addPrefix(lines: Line[], prefix = '*') {
  if (lines.every((line) => line.text.startsWith(prefix))) {
    return null;
  }

  const changes = lines.map((line) => ({ from: line.from, insert: prefix }));
  return { changes, userEvent: 'input.comment' };
}

/** Choose the direction from the ABAP lines and include SQL only when a delimiter changes. */
function starCommentEdit(state: EditorState, lines: Line[]) {
  if (lines.every(isQuoteComment)) {
    return null;
  }

  const abap = lines.filter((line) => abapLine(state, line));
  if (abap.some((line) => !isStarred(line))) {
    const targets = abap.length === lines.length ? abap : affectedByStarring(state, abap, lines);
    return addPrefix(targets);
  }

  const candidates = lines.filter(
    (line, index) => abapLine(state, line) || !sqlStar(line, lines[index - 1]),
  );
  const starred = candidates.filter(isStarred);
  const opaque =
    !abap.length && lines.every((line) => abapLanguage.isActiveAt(state, line.from, 1));
  const comments =
    starred.length === abap.length ? abap : affectedByUnstarring(state, starred, lines);
  if (!opaque || comments.length) {
    return removePrefix(comments);
  }

  const first = candidates[0];
  if (first && continuesSql(state, first)) {
    return toggleSqlContinuation(candidates);
  }
  return addPrefix(candidates) ?? removePrefix(starred);
}

/** A leading star after unfinished SQL may be a wildcard or multiplication operator. */
function continuesSql(state: EditorState, line: Line): boolean {
  for (let n = line.number; n > 1; n--) {
    const previous = state.doc.line(n - 1);
    const text = previous.text.trim();
    if (text && !text.startsWith('--')) {
      return !abapLine(state, previous) && !text.endsWith(';');
    }
  }
  return false;
}

/** Use a reversible SQL prefix on continuations where a star would be ambiguous. */
function toggleSqlContinuation(lines: Line[]) {
  if (lines.every(isStarred)) {
    return null;
  }

  const prefix = '-- ';
  return addPrefix(lines, prefix) ?? removePrefix(lines, prefix);
}

/** A wildcard or the end of a block comment is SQL syntax even beside a starred closer. */
function sqlStar(line: Line, previous: Line | undefined): boolean {
  if (!isStarred(line)) {
    return false;
  }
  const rest = line.text.slice(1).trimStart();
  // A selected, starred predecessor distinguishes a prefixed comma in a
  // commented field list from a wildcard in a live SELECT.
  if (rest.startsWith(',')) {
    return !previous || previous.number !== line.number - 1 || !isStarred(previous);
  }
  // Prefixing a block comment opener produces `*/*`, not a closing delimiter.
  return !rest || (line.text.startsWith('*/') && !line.text.startsWith('*/*'));
}

function removePrefix(comments: Line[], prefix = '*') {
  if (!comments.length) {
    return null;
  }

  const changes = comments.map((line) => ({ from: line.from, to: line.from + prefix.length }));
  return { changes, userEvent: 'delete.uncomment' };
}

/** Start offset of the enclosing MethodBlock / ExecSqlBlock around `pos`, or -1. */
function sqlHostBlock(state: EditorState, pos: number): number {
  for (
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
    node;
    node = node.parent
  ) {
    if (node.name === 'MethodBlock' || node.name === 'ExecSqlBlock') {
      return node.from;
    }
  }
  return -1;
}

/**
 * Lines in `lines` to star: all `abapLines`, plus any non-ABAP line whose language changes (or
 * belongs to a block whose closing delimiter changed language) when `abapLines` are starred.
 */
function affectedByStarring(state: EditorState, abapLines: Line[], lines: Line[]): Line[] {
  const changes = state.changes(abapLines.map((line) => ({ from: line.from, insert: '*' })));
  const changed = state.update({ changes }).state;
  const after = parsedState(changed, changed.doc.length);
  if (!after) {
    return abapLines;
  }
  const flipped = (line: Line) =>
    abapLine(state, line) !== abapLine(after, after.doc.lineAt(changes.mapPos(line.from)));
  const flippedBlocks = new Set(
    abapLines.filter((line) => flipped(line)).map((line) => sqlHostBlock(state, line.from)),
  );
  flippedBlocks.delete(-1);
  return lines.filter(
    (line) =>
      abapLine(state, line) || flipped(line) || flippedBlocks.has(sqlHostBlock(state, line.from)),
  );
}

/** Lines in `lines` to unstar: ABAP lines plus non-ABAP lines that become ABAP or share a reopened block. */
function affectedByUnstarring(state: EditorState, lines: Line[], selection: Line[]): Line[] {
  const changes = state.changes(lines.map((line) => ({ from: line.from, to: line.from + 1 })));
  const changed = state.update({ changes }).state;
  const after = parsedState(changed, changed.doc.length);
  if (!after) {
    return lines.filter((line) => abapLine(state, line));
  }
  const becameAbap = (line: Line) =>
    !abapLine(state, line) && abapLine(after, after.doc.lineAt(changes.mapPos(line.from)));
  const reopenedBlocks = new Set(
    lines
      .filter((line) => becameAbap(line))
      .map((line) => sqlHostBlock(after, changes.mapPos(line.from))),
  );
  reopenedBlocks.delete(-1);
  // A selection starting midway through an SQL expression can contain only starred
  // lines. Its leading operator still belongs to the preceding, unselected expression.
  let previous = 0;
  for (const line of selection) {
    const startsRange = line.number !== previous + 1;
    if (!isStarred(line) || (startsRange && continuesSql(state, line))) {
      reopenedBlocks.delete(sqlHostBlock(after, changes.mapPos(line.from)));
    }
    previous = line.number;
  }
  return lines.filter(
    (line) =>
      abapLine(state, line) ||
      becameAbap(line) ||
      reopenedBlocks.has(sqlHostBlock(after, changes.mapPos(line.from))),
  );
}
