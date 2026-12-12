import { ensureSyntaxTree, indentRange, syntaxTree } from '@codemirror/language';
import type { ChangeSpec, EditorState, StateCommand } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

/** Options of prettyPrint. */
export interface PrettyPrintOptions {
  /** The case keywords get: `upper` (default, as SAP's pretty printer) or `lower`. */
  keywordCase?: 'upper' | 'lower';
}

// Keyword nodes: plain and operator keywords, event, section and declaration keywords, and the
// block keywords, which are named after their word (IF, ENDIF, END_OF_DEFINITION).
const KEYWORD =
  /^(?:Keyword|OperatorWord|EventKeyword|SectionKeyword|DeclarationKeyword|[A-Z][A-Z_]*)$/u;

/** The native SQL of an EXEC SQL block: from the end of `EXEC SQL.` to ENDEXEC. */
function sqlBody(block: SyntaxNode): { from: number; to: number } {
  return {
    from: block.firstChild?.to ?? block.to,
    to: block.getChild('ENDEXEC')?.from ?? block.to,
  };
}

/** The changes that put the document's keywords in `keywordCase`. */
function keywordChanges(state: EditorState, keywordCase: 'upper' | 'lower'): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  // Native SQL between EXEC SQL and ENDEXEC is not ABAP: its words keep their case.
  let sql = { from: -1, to: -1 };
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'ExecSqlBlock') sql = sqlBody(node.node);
      if (!KEYWORD.test(node.name) || (node.from >= sql.from && node.to <= sql.to))
        return undefined;
      const text = state.doc.sliceString(node.from, node.to);
      const cased = keywordCase === 'upper' ? text.toUpperCase() : text.toLowerCase();
      if (cased !== text) changes.push({ from: node.from, to: node.to, insert: cased });
      return false;
    },
  });
  return changes;
}

/**
 * A command that formats the whole document as SAP's pretty printer does: keywords in upper (or
 * lower) case and every line reindented. Names, literals, string templates, comments, pragmas and
 * native SQL keep their text. Bind it in a keymap: `{ key: 'Shift-F1', run: prettyPrint() }`.
 */
export function prettyPrint({ keywordCase = 'upper' }: PrettyPrintOptions = {}): StateCommand {
  return ({ state, dispatch }) => {
    // Finish the parse, then move the finished tree into a state: indentRange reads the state's
    // tree, which otherwise is what the parse had reached when the state was made.
    if (!ensureSyntaxTree(state, state.doc.length, 1000)) return false;
    const parsed = state.update({}).state;
    const keywords = keywordChanges(parsed, keywordCase);
    // Both change sets apply to the original document: one rewrites words, the other only the
    // whitespace at line starts, so they never overlap.
    const changes = state.changes([...keywords, indentRange(parsed, 0, state.doc.length)]);
    if (!changes.empty) dispatch(state.update({ changes, userEvent: 'format' }));
    return true;
  };
}
