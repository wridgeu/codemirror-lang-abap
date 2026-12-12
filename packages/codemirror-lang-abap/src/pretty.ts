import { ensureSyntaxTree, indentRange, syntaxTree } from '@codemirror/language';
import type { ChangeSpec, EditorState, StateCommand } from '@codemirror/state';
import { IterMode } from '@lezer/common';

/** Options of prettyPrint. */
export interface PrettyPrintOptions {
  /** The case keywords get: `upper` (default, as SAP's pretty printer) or `lower`. */
  keywordCase?: 'upper' | 'lower';
}

// Keyword nodes: plain and operator keywords, event, section and declaration keywords, and the
// block keywords, which are named after their word (IF, ENDIF, END_OF_DEFINITION).
const KEYWORD =
  /^(?:Keyword|OperatorWord|EventKeyword|SectionKeyword|DeclarationKeyword|[A-Z][A-Z_]*)$/u;

interface Range {
  from: number;
  to: number;
}

/**
 * The SQL in the document, which is not ABAP: the native SQL of each EXEC SQL block (from the end
 * of `EXEC SQL.` to ENDEXEC) and each AMDP body, mounted as SQL by abapWithSql or not.
 */
function sqlRanges(state: EditorState): Range[] {
  const ranges: Range[] = [];
  syntaxTree(state).iterate({
    // The ABAP tree: abapWithSql mounts SQL trees on the bodies.
    mode: IterMode.IgnoreMounts,
    enter(node) {
      if (node.name === 'SqlScript') ranges.push({ from: node.from, to: node.to });
      else if (node.name === 'ExecSqlBlock') {
        const block = node.node;
        const end = block.getChild('ENDEXEC');
        ranges.push({ from: block.firstChild?.to ?? block.to, to: end?.from ?? block.to });
      } else return undefined;
      return false;
    },
  });
  return ranges;
}

const inside = (ranges: readonly Range[], from: number, to: number) =>
  ranges.some((r) => from >= r.from && to <= r.to);

/** The changes that put the document's keywords outside `sql` in `keywordCase`. */
function keywordChanges(
  state: EditorState,
  keywordCase: 'upper' | 'lower',
  sql: readonly Range[],
): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  syntaxTree(state).iterate({
    mode: IterMode.IgnoreMounts,
    enter(node) {
      if (!KEYWORD.test(node.name) || inside(sql, node.from, node.to)) return undefined;
      const text = state.doc.sliceString(node.from, node.to);
      const cased = keywordCase === 'upper' ? text.toUpperCase() : text.toLowerCase();
      if (cased !== text) changes.push({ from: node.from, to: node.to, insert: cased });
      return false;
    },
  });
  return changes;
}

/**
 * The changes that reindent every line, but for the lines inside `sql` (whose whitespace may sit
 * in a string literal): a line inside starts after a range's start and ends before its end.
 */
function indentChanges(state: EditorState, sql: readonly Range[]): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  // One pass over all lines, so that each line sees the new indentation of the lines above.
  const indent = indentRange(state, 0, state.doc.length);
  const indented = indent.apply(state.doc);
  indent.iterChangedRanges((from, to, fromB, toB) => {
    const line = state.doc.lineAt(from);
    if (!sql.some((r) => line.from > r.from && line.to < r.to)) {
      changes.push({ from, to, insert: indented.sliceString(fromB, toB) });
    }
  });
  return changes;
}

/**
 * A command that formats the whole document as SAP's pretty printer does: keywords in upper (or
 * lower) case and every line reindented. Names, literals, string templates, comments, pragmas,
 * native SQL and AMDP bodies keep their text, and the lines of native SQL and AMDP bodies their
 * indentation. Bind it in a keymap: `{ key: 'Shift-F1', run: prettyPrint() }`.
 */
export function prettyPrint({ keywordCase = 'upper' }: PrettyPrintOptions = {}): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false;
    // Finish the parse, then move the finished tree into a state: indentRange reads the state's
    // tree, which otherwise is what the parse had reached when the state was made.
    if (!ensureSyntaxTree(state, state.doc.length, 1000)) return false;
    const parsed = state.update({}).state;
    const sql = sqlRanges(parsed);
    // Both change sets apply to the original document: one rewrites words, the other only the
    // whitespace at line starts, so they never overlap.
    const changes = state.changes([
      ...keywordChanges(parsed, keywordCase, sql),
      ...indentChanges(parsed, sql),
    ]);
    if (!changes.empty) dispatch(state.update({ changes, userEvent: 'format' }));
    return true;
  };
}
