import {
  DocInput,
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

import { closer, closerOf, isPart, openBlock, openEnded, sqlBody } from './blocks.ts';
import { abapLanguage } from './language.ts';
import { isWord, lastCode } from './siblings.ts';

/** A block's opening statement: the block, its opening keyword and its closer (END-OF-DEFINITION). */
interface Opener {
  block: SyntaxNode;
  keyword: SyntaxNode;
  close: string;
}

/** Whether a closer for the opener's block stands outside of the block around: the two cross. */
function strayCloser(state: EditorState, { block, close }: Opener): boolean {
  const word = close.toLowerCase();
  for (let node: SyntaxNode | null = block; node; node = node.parent) {
    for (let next = node.nextSibling; next; next = next.nextSibling) {
      if (isWord(next.firstChild, word, state.doc)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether the closer of the opener's block is missing right below the opener. With a branch or a
 * section further down (`IF a.` and its ELSE), it is missing behind that one.
 */
function lacksCloser(state: EditorState, opener: Opener): boolean {
  const { block } = opener;
  return !closer(block) && !isPart(lastCode(block.lastChild)!.name) && !strayCloser(state, opener);
}

/** The opening statement whose period is right before `pos`, or null. */
function openerAt(tree: Tree, pos: number): Opener | null {
  const period = tree.resolveInner(pos, -1);
  const header = period.name === '.' ? period.parent : null;
  const block = header?.parent;
  const keyword = header?.firstChild;
  const close = keyword && closerOf.get(keyword.name)?.replaceAll('_', '-');
  // A branch (CATCH, WHEN, ELSE) ends with its block's closer, not one of its own.
  return block && close && !openEnded(block.name) ? { block, keyword, close } : null;
}

/** End of the code before `end` on its line: past blanks, and comments and pragmas after code. */
function codeEndBefore(state: EditorState, tree: Tree, line: Line, end: number): number {
  for (;;) {
    const node = tree.resolveInner(end, -1);
    if (node.name !== 'LineComment' && node.name !== 'Pragma') {
      return end;
    }
    end = line.from + state.sliceDoc(line.from, node.from).trimEnd().length;
  }
}

/** The change Enter makes at the end of an unclosed block's opening statement, or null. */
function closeBlock(state: EditorState, tree: Tree, range: SelectionRange) {
  const line = state.doc.lineAt(range.head);
  // A comment or pragma after the opening statement stays on its line.
  const pos = line.from + state.sliceDoc(line.from, range.head).trimEnd().length;
  const end = codeEndBefore(state, tree, line, pos);
  const opener = abapLanguage.isActiveAt(state, end) ? openerAt(tree, end) : null;
  if (!opener || !lacksCloser(state, opener)) {
    return null;
  }
  const close = closingLine(state, opener);
  const cx = new IndentContext(state, { simulateBreak: pos, simulateDoubleBreak: true });
  const inner = indentString(state, getIndentation(cx, pos) ?? 0);
  return {
    range: EditorSelection.cursor(pos + 1 + inner.length),
    // Lines, not `\n`: a string insert splits at the configured line separator only.
    changes: { from: pos, to: line.to, insert: Text.of(['', inner, close]) },
  };
}

/** Preserve the header's literal indentation and match an all-lowercase opener. */
function closingLine(state: EditorState, { keyword, close }: Opener) {
  const opener = state.sliceDoc(keyword.from, keyword.to);
  const head = state.doc.lineAt(keyword.from).text;
  const outer = head.slice(0, head.search(/\S/u));
  return `${outer}${opener === opener.toLowerCase() ? close.toLowerCase() : close}.`;
}

// Milliseconds an editor command may spend waiting for a parse.
const COMMAND_PARSE_BUDGET = 50;

/** Publish any parse progress to language and indentation queries without changing the view. */
function parsedState(state: EditorState, through: number): EditorState | null {
  return ensureSyntaxTree(state, through, COMMAND_PARSE_BUDGET) && state.update({}).state;
}

/**
 * Whether Enter at `range` could be at the end of a period-ended opening statement, by the text
 * and tree up to it: any other Enter must not wait for the whole document to parse.
 */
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
  return openerAt(local, codeEndBefore(state, local, line, pos)) !== null;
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
  const headers = new Set(state.selection.ranges.map(({ head }) => state.doc.lineAt(head).from));
  if (headers.size < state.selection.ranges.length) {
    return false;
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

const isBlank = (line: Line) => !/\S/u.test(line.text);

/** The lines the selection covers: without the blank ones, unless there are no others. */
function selectedLines(state: EditorState): Line[] {
  const lines: Line[] = [];
  for (const range of state.selection.ranges) {
    // A selection ending at a line start leaves that line out.
    const end = range.empty ? range.to : range.to - 1;
    for (let pos = range.from; pos <= end;) {
      const line = state.doc.lineAt(pos);
      if (lines.at(-1)?.from !== line.from) {
        lines.push(line);
      }
      pos = line.to + 1;
    }
  }
  return lines.every(isBlank) ? lines : lines.filter((line) => !isBlank(line));
}

/**
 * The EXEC SQL block or AMDP method around `pos`, which `node` holds: the numbers of the lines of
 * its header, and whether `pos` is in its SQL. Null for any other place.
 */
function sqlBlock(state: EditorState, node: SyntaxNode, pos: number) {
  // A blank line at the end of the text stands behind the block that it goes on.
  let block: SyntaxNode | null = openBlock(node, pos);
  while (block && block.name !== 'ExecSqlBlock' && block.name !== 'MethodBlock') {
    block = block.parent;
  }
  const body = block && sqlBody(block, new DocInput(state.doc));
  if (!block || !body) {
    return null;
  }
  const first = state.doc.lineAt(block.from).number;
  const last = state.doc.lineAt(body.from).number;
  return {
    header: Array.from({ length: last - first + 1 }, (_, i) => first + i),
    inBody: pos >= body.from && (pos < body.to || !closer(block)),
  };
}

function classifyLine(state: EditorState, line: Line) {
  const start = line.to - line.text.trimStart().length;
  const node = syntaxTree(state).resolve(start, 1);
  const block = sqlBlock(state, node, start);
  // EXEC SQL can contain ABAP quote comments. A column-one star, however,
  // can be an SQL operator even when the host parser calls it a LineComment.
  const quote = node.name === 'LineComment' && !isStarred(line);
  return {
    line,
    sql: block !== null && block.inBody && !quote,
    mounted: !abapLanguage.isActiveAt(state, start, 1),
    closing: node.name === 'ENDMETHOD' || node.name === 'ENDEXEC',
    header: block?.header ?? [],
  };
}

type CommentLine = ReturnType<typeof classifyLine>;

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
  const parsed = parsedState(state, lines.at(-1)!.to);
  if (!parsed) {
    // Until the language is known, no marker is safe: `"` opens a comment in ABAP, a name in SQL.
    return true;
  }

  const edit = starCommentEdit(
    parsed,
    lines.map((line) => classifyLine(parsed, line)),
  );
  if (edit === 'preserve') {
    return true;
  }
  if (edit === 'defer') {
    // The next binding reads the language from the view's own tree, which may end before the lines.
    if (syntaxTree(state) !== syntaxTree(parsed)) {
      view.dispatch(state.update({}));
    }
    return false;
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

const SQL_COMMENT = '-- ';

/**
 * Plan from the uncommented document. Starring a line of the header turns the selected body
 * into ABAP. With only the closer selected it stays SQL and needs SQL comments.
 * Leave unrelated SQL blocks alone in disjoint selections.
 */
function commentTargets(lines: CommentLine[]) {
  const selected = new Set(lines.map(({ line }) => line.number));
  const closing = new Set(lines.filter((item) => item.closing).map((item) => item.header[0]));
  const targets = new Map<number, string>();
  for (const { line, sql, header } of lines) {
    if (!sql || header.some((number) => selected.has(number))) {
      targets.set(line.number, '*');
    } else if (closing.has(header[0])) {
      targets.set(line.number, SQL_COMMENT);
    }
  }
  return targets;
}

/** Only an ABAP line in the restored tree may lose a star. Never infer this from SQL text. */
function restoredTargets(state: EditorState, lines: CommentLine[]) {
  // Never simulate deleting a bare SQL wildcard: the empty line loses its token.
  const starred = lines.filter(
    ({ line, sql }) => isStarred(line) && (!sql || line.text.trimEnd() !== '*'),
  );
  const changes = starred.map(({ line: { from } }) => ({ from, to: from + 1 }));
  const transaction = state.update({ changes, filter: false });
  const through = transaction.changes.mapPos(lines.at(-1)!.line.to);
  const restored = parsedState(transaction.state, through);
  if (!restored) {
    return null;
  }
  const after = lines.map(({ line }) => classifyLine(restored, restored.doc.line(line.number)));
  const targets = commentTargets(after);
  for (const { line } of lines) {
    const prefix = targets.get(line.number);
    if (prefix && !line.text.startsWith(prefix)) {
      targets.delete(line.number);
    }
  }
  return targets;
}

function starCommentEdit(state: EditorState, selection: CommentLine[]) {
  const lines = selection.map((item) => item.line);
  const abap = selection.filter((item) => !item.sql);
  if (lines.every(isQuoteComment)) {
    return selection.some((item) => item.sql && !item.mounted) ? 'preserve' : 'defer';
  }
  if (abap.length === lines.length) {
    return lines.every(isBlank) ? 'defer' : togglePrefix(lines, '*');
  }

  const add = abap.some(({ line }) => !isStarred(line));
  const targets = add ? commentTargets(selection) : restoredTargets(state, selection);
  if (!targets) {
    return 'preserve';
  }
  if (!targets.size) {
    if (selection.every((item) => item.mounted)) {
      return 'defer';
    }
    return lines.every(isStarred) ? 'preserve' : togglePrefix(lines, SQL_COMMENT);
  }

  return prefixEdit(
    lines.filter(({ number }) => targets.has(number)),
    ({ number }) => targets.get(number)!,
    add,
  );
}

function togglePrefix(lines: Line[], prefix: string) {
  const add = !lines.every((line) => line.text.startsWith(prefix));
  return prefixEdit(lines, () => prefix, add);
}

/** Add each line's comment prefix, or remove it. */
function prefixEdit(lines: Line[], prefixOf: (line: Line) => string, add: boolean) {
  const changes = lines.map((line) =>
    add
      ? { from: line.from, insert: prefixOf(line) }
      : { from: line.from, to: line.from + prefixOf(line).length },
  );
  return { changes, userEvent: add ? 'input.comment' : 'delete.uncomment' };
}
