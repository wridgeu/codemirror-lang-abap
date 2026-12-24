import { ensureSyntaxTree, indentRange, syntaxTree } from '@codemirror/language';
import type { ChangeSpec, EditorState, StateCommand } from '@codemirror/state';
import { IterMode, type SyntaxNode } from '@lezer/common';

import { KEYWORD } from './nodes.ts';

/** Options of prettyPrint. */
export interface PrettyPrintOptions {
  /** The case keywords get: `upper` (default, as SAP's pretty printer) or `lower`. */
  keywordCase?: 'upper' | 'lower';
}

/** A native SQL or AMDP body. */
interface Range {
  from: number;
  /** Where its closing statement starts, or without one the end of its block. */
  to: number;
  /** No closing statement ends it: its block's end (the document's) is still in it. */
  open?: boolean;
}

/** The body of a block from `from` to its closing statement `closer`, which it may lack yet. */
function bodyOf(block: SyntaxNode, from: number, closer: string): Range {
  const end = block.getChild(closer);
  return end ? { from, to: end.from } : { from, to: block.to, open: true };
}

/** The body of an AMDP method (`node` its SqlScript) or of EXEC SQL. */
function sqlBody(node: SyntaxNode): Range {
  if (node.name === 'SqlScript') return bodyOf(node.parent ?? node, node.from, 'ENDMETHOD');
  return bodyOf(node, node.firstChild?.to ?? node.to, 'ENDEXEC');
}

/** Collect keyword edits and the native SQL ranges to exclude from indentation in one walk. */
function keywordChanges(state: EditorState, keywordCase: 'upper' | 'lower') {
  const changes: ChangeSpec[] = [];
  const sql: Range[] = [];
  syntaxTree(state).iterate({
    // Read the ABAP tree even when abapWithSql mounts SQL trees on the bodies.
    mode: IterMode.IgnoreMounts,
    enter(node) {
      if (node.name === 'SqlScript' || node.name === 'ExecSqlBlock') {
        sql.push(sqlBody(node.node));
        // Visit EXEC SQL's header and ENDEXEC, but leave the SQL between them alone.
        return node.name === 'ExecSqlBlock' ? undefined : false;
      }
      if (!KEYWORD.test(node.name)) return undefined;
      const last = sql.at(-1);
      if (last && node.from >= last.from && node.to <= last.to) return false;
      const text = state.doc.sliceString(node.from, node.to);
      const cased = keywordCase === 'upper' ? text.toUpperCase() : text.toLowerCase();
      if (cased !== text) changes.push({ from: node.from, to: node.to, insert: cased });
      return false;
    },
  });
  return { changes, sql };
}

/**
 * The changes that reindent every line, but for the lines whose text starts inside `sql`: their
 * indentation is SQL text (it may sit in a string literal), even on a line that ENDEXEC closes.
 */
function indentChanges(state: EditorState, sql: readonly Range[]): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  // One pass over all lines, so that each line sees the new indentation of the lines above.
  const indent = indentRange(state, 0, state.doc.length);
  // Changes and SQL bodies are both ordered, so each body is passed only once.
  let index = 0;
  indent.iterChanges((from, to, ...[, , insert]) => {
    let body = sql[index];
    // A change replaces a line's indentation: `to` is where the line's text starts, at the end
    // of an open body (a last line of only spaces) still in it.
    while (body && (body.open && body.to === state.doc.length ? to > body.to : to >= body.to))
      body = sql[++index];
    if (body && to >= body.from) return;
    changes.push({ from, to, insert });
  });
  return changes;
}

/**
 * A command that formats the whole document as SAP's pretty printer does: keywords in upper (or
 * lower) case and every line reindented. Names, literals, template literal text (outside `{ ... }`
 * interpolations), comments, pragmas, native SQL and AMDP bodies keep their text, and the lines of
 * native SQL and AMDP bodies their indentation. Bind it in a keymap: `{ key: 'Shift-F1', run: prettyPrint() }`.
 */
export function prettyPrint({ keywordCase = 'upper' }: PrettyPrintOptions = {}): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false;
    // Finish the parse, then move the finished tree into a state: indentRange reads the state's
    // tree, which otherwise is what the parse had reached when the state was made.
    if (!ensureSyntaxTree(state, state.doc.length, 1000)) return false;
    const parsed = state.update({}).state;
    const { changes: keywords, sql } = keywordChanges(parsed, keywordCase);
    // Both change sets apply to the original document: one rewrites words, the other only the
    // whitespace at line starts, so they never overlap.
    const changes = state.changes([...keywords, ...indentChanges(parsed, sql)]);
    if (!changes.empty) dispatch(state.update({ changes, userEvent: 'format' }));
    return true;
  };
}
