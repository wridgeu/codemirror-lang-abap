import {
  DocInput,
  ensureSyntaxTree,
  getIndentation,
  IndentContext,
  indentString,
  syntaxTree,
} from '@codemirror/language';
import {
  type ChangeDesc,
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

/** The lines of a selected range: without the blank ones, unless there are no others. */
function linesOf(doc: Text, range: SelectionRange): Line[] {
  const first = doc.lineAt(range.from).number;
  // A selection ending at a line start leaves that line out.
  const last = doc.lineAt(range.empty ? range.to : range.to - 1).number;
  const lines = Array.from({ length: last - first + 1 }, (_, i) => doc.line(first + i));
  return lines.every(isBlank) ? lines : lines.filter((line) => !isBlank(line));
}

/** The lines that the selection covers, each once: two ranges may share one. */
const selectedLines = ({ doc, selection }: EditorState): Line[] =>
  selection.ranges
    .flatMap((range) => linesOf(doc, range))
    .filter((line, i, all) => line.from !== all[i - 1]?.from);

/** An EXEC SQL block or AMDP method, seen from a place in it. */
interface SqlBlock {
  from: number;
  /** The numbers of the lines of its header. */
  header: number[];
  /** Whether the place is in its SQL. */
  inBody: boolean;
}

/** The SQL block around `pos`, or null. */
function sqlBlock(state: EditorState, pos: number): SqlBlock | null {
  // A blank line at the end of the text stands behind the block that it goes on.
  let block: SyntaxNode | null = openBlock(syntaxTree(state).resolve(pos, 1), pos);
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
    from: block.from,
    header: Array.from({ length: last - first + 1 }, (_, i) => first + i),
    inBody: pos >= body.from && (pos < body.to || !closer(block)),
  };
}

const STAR = '*';
const SQL_COMMENT = '-- ';

/** A selected line, with what tells its comment. */
interface CommentLine {
  line: Line;
  block: SqlBlock | null;
  /** Whether abapWithSql reads it as a language of its own there. */
  mounted: boolean;
  /** Whether it is an ABAP comment with `"`, which EXEC SQL may hold too. */
  quote: boolean;
}

function classifyLine(state: EditorState, line: Line): CommentLine {
  const start = line.to - line.text.trimStart().length;
  const { name } = syntaxTree(state).resolve(start, 1);
  return {
    line,
    block: sqlBlock(state, start),
    mounted: !abapLanguage.isActiveAt(state, start, 1),
    quote: name === 'LineComment' && !line.text.startsWith(STAR),
  };
}

/** Reads the lines of the document, or null without a parse in time. */
function readLines(state: EditorState, lines: Line[]): CommentLine[] | null {
  const parsed = parsedState(state, lines.at(-1)!.to);
  return parsed && lines.map((line) => classifyLine(parsed, line));
}

/** The comment of the language that the line is in. */
const ownComment = ({ block }: CommentLine) => (block?.inBody ? SQL_COMMENT : STAR);

/**
 * The comment that each line gets: that of its language, but `*` if a line of its block's header
 * gets one too, which leaves no SQL block.
 */
function commentsFor(lines: CommentLine[]): string[] {
  const selected = new Set(lines.map(({ line }) => line.number));
  return lines.map((item) =>
    item.block?.header.some((number) => selected.has(number)) ? STAR : ownComment(item),
  );
}

/** The changes that comment the lines. */
const comment = (lines: CommentLine[]) =>
  commentsFor(lines).map((insert, i) => ({ from: lines[i]!.line.from, insert }));

/** The comment in column 1 of the line, if there is one. */
const commentOn = ({ line }: CommentLine) =>
  [STAR, SQL_COMMENT].find((text) => line.text.startsWith(text));

/** The changes that take away the comments, which every line has. */
const uncomment = (lines: CommentLine[]) =>
  lines.map((item) => ({ from: item.line.from, to: item.line.from + commentOn(item)!.length }));

/**
 * Whether Mod-/ would put the comments of the lines there, by the text without them: `bare`, after
 * `changes`. The SQL blocks that the lines are in must start there too: a note without its `*` can
 * take the EXEC below it for one of its words, and what follows for ABAP.
 */
function wouldComment(bare: EditorState, changes: ChangeDesc, lines: CommentLine[]): boolean {
  const comments = commentsFor(
    lines.map(({ line }) => classifyLine(bare, bare.doc.line(line.number))),
  );
  const starts = new Set(
    lines.flatMap(({ block }) => (block?.inBody ? [changes.mapPos(block.from)] : [])),
  );
  return (
    lines.every((item, i) => commentOn(item) === comments[i]) &&
    [...starts].every((from) => sqlBlock(bare, from)?.from === from)
  );
}

/**
 * Whether every line is commented, or null without a parse in time. A `*` in SQL may be an operator
 * (`* 2 AS total`). It is a comment where Mod-/ would put one: `*ENDEXEC.` is SQL only because it no
 * longer ends its block.
 */
function areCommented(state: EditorState, lines: CommentLine[]): boolean | null {
  if (lines.every((item) => commentOn(item) === ownComment(item))) {
    return true;
  }
  if (!lines.every(commentOn)) {
    return false;
  }
  const edit = state.update({ changes: uncomment(lines), filter: false });
  const bare = parsedState(edit.state, edit.changes.mapPos(lines.at(-1)!.line.to));
  return bare && wouldComment(bare, edit.changes, lines);
}

/** What Mod-/ does to the lines, or null without a parse in time. */
function commentEdit(state: EditorState, lines: CommentLine[]) {
  const commented = areCommented(state, lines);
  if (commented === null) {
    return null;
  }
  return commented
    ? { changes: uncomment(lines), userEvent: 'delete.uncomment' }
    : { changes: comment(lines), userEvent: 'input.comment' };
}

/**
 * Whether the lines are for the next binding of the key, CodeMirror's toggleComment, which uses the
 * comment token of their language: SQL that has one, `"` comments or blank ABAP lines. SQL with a
 * `*` may be a commented ENDMETHOD.
 */
const isForNextBinding = (lines: CommentLine[]) =>
  lines.every((item) => item.mounted && commentOn(item) !== STAR) ||
  lines.every(({ quote }) => quote) ||
  lines.every(({ line, block }) => !block?.inBody && isBlank(line));

/**
 * Comments the selected lines in column 1, with `*` or in SQL with `-- `, or uncomments them if all
 * are commented.
 */
export const toggleStarComment: Command = (view) => {
  const { state } = view;
  if (state.readOnly) {
    return false;
  }
  const lines = readLines(state, selectedLines(state));
  if (lines && isForNextBinding(lines)) {
    // It reads the language from the view's own tree, which may end before the lines.
    const update = state.update({});
    if (syntaxTree(update.state) !== syntaxTree(state)) {
      view.dispatch(update);
    }
    return false;
  }
  // Without a parse in time no comment is safe: `"` opens one in ABAP, a name in SQL.
  const edit = lines && commentEdit(state, lines);
  if (edit) {
    view.dispatch(state.update({ ...edit, scrollIntoView: true }));
  }
  return true;
};
