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
import type { Command, EditorView } from '@codemirror/view';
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
      if (next.type.isError && next.getChild(name)) return true;
    }
  }
  return false;
}

/** The opening statement, ended by its period, that ends at `pos`, or null. */
function headerAt(tree: Tree, pos: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node;) {
    if (node.name === 'BlockHeader')
      return node.to === pos && node.lastChild?.name === '.' ? node : null;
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
    if (node.name !== 'LineComment' && node.name !== 'Pragma') break;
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
  if (!block) return null;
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

/** Whether Enter at `range` could be at the end of a period-ended opening statement. */
function mayCloseBlock(state: EditorState, range: SelectionRange): boolean {
  if (!range.empty) return false;
  const line = state.doc.lineAt(range.head);
  if (
    /\S/u.test(state.sliceDoc(range.head, line.to)) ||
    !state.sliceDoc(line.from, range.head).includes('.')
  )
    return false;
  const local = ensureSyntaxTree(state, range.head, 5);
  if (!local) return true;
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
  if (state.readOnly || !state.selection.ranges.every((range) => mayCloseBlock(state, range)))
    return false;
  // Decline when multiple cursors share the same header line to avoid duplicate closers.
  if (state.selection.ranges.length > 1) {
    const seen = new Set<number>();
    for (const range of state.selection.ranges) {
      const lineFrom = state.doc.lineAt(range.head).from;
      if (seen.has(lineFrom)) return false;
      seen.add(lineFrom);
    }
  }
  // Only the whole document's tree tells that nothing closes the block: the closer may lie past
  // what the editor has parsed. Without it in time, Enter only breaks the line.
  const tree = ensureSyntaxTree(state, state.doc.length, COMMAND_PARSE_BUDGET);
  if (!tree) return false;
  let all = true;
  const spec = state.changeByRange((range) => {
    const change = closeBlock(state, tree, range);
    all &&= change !== null;
    return change ?? { range };
  });
  if (!all) return false;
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
      if (lines.at(-1)?.from !== line.from && /\S/u.test(line.text)) lines.push(line);
      pos = line.to + 1;
    }
  }
  return lines;
}

/** Whether ABAP is the language at the start of a line: a `*` there is an ABAP comment. */
function abapLine(state: EditorState, line: Line): boolean {
  // Without a SQL overlay the language is still ABAP throughout an opaque AMDP body.
  const start = line.to - line.text.trimStart().length;
  return (
    abapLanguage.isActiveAt(state, line.from, 1) &&
    syntaxTree(state).resolve(start, 1).name !== 'SqlScript'
  );
}

/**
 * Comment toggling as in ADT (Ctrl+7): a `*` in column 1 of each selected ABAP line, or, when every
 * selected line has one, the `*` taken away (see uncomment). Lines that are all `"` comments are
 * left to toggleComment, and so are pure SQL selections unless unstarring them restores a starred
 * SQL block delimiter (`*ENDMETHOD.` / `*ENDEXEC.`). In mixed ABAP/SQL selections, SQL lines are
 * only starred when starring the ABAP lines flips their language or their enclosing SQL block's
 * delimiter.
 */
export const toggleStarComment: Command = (view) => {
  let { state } = view;
  if (state.readOnly) return false;
  const lines = selectedLines(state);
  const last = lines.at(-1);
  if (!last) return false;
  const tree = ensureSyntaxTree(state, last.to, COMMAND_PARSE_BUDGET);
  if (!tree) return false;
  // Language queries use the state's tree. Dispatch edits against the original view state.
  if (tree !== syntaxTree(state)) state = state.update({}).state;
  if (lines.every((line) => line.text.startsWith('*'))) return uncomment(view, state, lines);
  const abapLines = lines.filter((line) => abapLine(state, line));
  if (!abapLines.length) {
    const starredLines = lines.filter((line) => line.text.startsWith('*'));
    return starredLines.length ? uncomment(view, state, starredLines) : false;
  }
  if (lines.every((line) => line.text.trimStart().startsWith('"'))) return false;
  const starred =
    abapLines.length < lines.length ? affectedByStarring(state, abapLines, lines) : lines;
  if (starred.every((line) => line.text.startsWith('*'))) {
    return uncomment(
      view,
      state,
      lines.filter((line) => line.text.startsWith('*')),
    );
  }
  const changes = starred.map((line) => ({ from: line.from, insert: '*' }));
  view.dispatch(view.state.update({ changes, userEvent: 'input.comment', scrollIntoView: true }));
  return true;
};

/** Start offset of the enclosing MethodBlock / ExecSqlBlock around `pos`, or -1. */
function sqlHostBlock(state: EditorState, pos: number): number {
  for (
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
    node;
    node = node.parent
  ) {
    if (node.name === 'MethodBlock' || node.name === 'ExecSqlBlock') return node.from;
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
  if (!ensureSyntaxTree(changed, changes.mapPos(state.doc.length), COMMAND_PARSE_BUDGET))
    return abapLines;
  const after = changed.update({}).state;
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

/**
 * Takes the `*` off starred lines that are ABAP comments. Off SQL lines too when taking `*` off
 * makes them ABAP (or restores the closing delimiter of their own SQL block). A `*` of the SQL
 * itself (`SELECT` on one line, `*` on the next) stays.
 */
function uncomment(view: EditorView, state: EditorState, lines: Line[]): boolean {
  const comments = lines.filter((line) => abapLine(state, line));
  const taken = comments.length < lines.length ? affectedByUnstarring(state, lines) : comments;
  if (!taken.length) return false;
  const changes = taken.map((line) => ({ from: line.from, to: line.from + 1 }));
  view.dispatch(
    view.state.update({ changes, userEvent: 'delete.uncomment', scrollIntoView: true }),
  );
  return true;
}

/** Lines in `lines` to unstar: ABAP lines plus non-ABAP lines that become ABAP or share a reopened block. */
function affectedByUnstarring(state: EditorState, lines: Line[]): Line[] {
  const changes = state.changes(lines.map((line) => ({ from: line.from, to: line.from + 1 })));
  const changed = state.update({ changes }).state;
  if (!ensureSyntaxTree(changed, changes.mapPos(state.doc.length), COMMAND_PARSE_BUDGET)) {
    return lines.filter((line) => abapLine(state, line));
  }
  const after = changed.update({}).state;
  const becameAbap = (line: Line) =>
    !abapLine(state, line) && abapLine(after, after.doc.lineAt(changes.mapPos(line.from)));
  const reopenedBlocks = new Set(
    lines
      .filter((line) => becameAbap(line))
      .map((line) => sqlHostBlock(after, changes.mapPos(line.from))),
  );
  reopenedBlocks.delete(-1);
  return lines.filter(
    (line) =>
      abapLine(state, line) ||
      becameAbap(line) ||
      reopenedBlocks.has(sqlHostBlock(after, changes.mapPos(line.from))),
  );
}
