import { ensureSyntaxTree, indentRange, syntaxTree } from '@codemirror/language';
import type { ChangeSpec, EditorState, StateCommand } from '@codemirror/state';
import { IterMode, type SyntaxNodeRef } from '@lezer/common';

import { type Span, sqlBody } from './blocks.ts';
import { KEYWORD } from './nodes.ts';

/** Options of prettyPrint. */
export interface PrettyPrintOptions {
  /** The case keywords get: `upper` (default, as SAP's pretty printer) or `lower`. */
  keywordCase?: 'upper' | 'lower';
}

/** Tells whether a position is in native SQL, which keeps its text and its indentation. */
type InSql = (pos: number) => boolean;

function nativeSql(state: EditorState): InSql {
  const { doc } = state;
  const source = {
    length: doc.length,
    read: (from: number, to: number) => doc.sliceString(from, to),
  };
  const bodies: Span[] = [];
  walk(state, (node) => {
    const body = sqlBody(node, source);
    if (body) bodies.push(body);
  });
  return (pos) => bodies.some(({ from, to }) => from <= pos && pos < to);
}

/** Calls `enter` for the nodes of the ABAP tree, also where abapWithSql mounts SQL trees. */
const walk = (state: EditorState, enter: (node: SyntaxNodeRef) => void) =>
  syntaxTree(state).iterate({ mode: IterMode.IgnoreMounts, enter });

/** The changes that write every keyword in `keywordCase`. */
function keywordChanges(state: EditorState, keywordCase: 'upper' | 'lower', inSql: InSql) {
  const changes: ChangeSpec[] = [];
  walk(state, ({ name, from, to }) => {
    if (!KEYWORD.test(name) || inSql(from)) return;
    const text = state.doc.sliceString(from, to);
    const insert = keywordCase === 'upper' ? text.toUpperCase() : text.toLowerCase();
    if (insert !== text) changes.push({ from, to, insert });
  });
  return changes;
}

/**
 * The changes that reindent every line that does not start in native SQL: there the blanks may
 * be part of a string literal.
 */
function indentChanges(state: EditorState, inSql: InSql) {
  const changes: ChangeSpec[] = [];
  // One pass over all lines, so that each line sees the new indentation of the lines above.
  indentRange(state, 0, state.doc.length).iterChanges((from, to, ...[, , insert]) => {
    if (!inSql(from)) changes.push({ from, to, insert });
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
    const inSql = nativeSql(parsed);
    // Both change sets apply to the original document: one rewrites words, the other only the
    // whitespace at line starts, so they never overlap.
    const changes = state.changes([
      ...keywordChanges(parsed, keywordCase, inSql),
      ...indentChanges(parsed, inSql),
    ]);
    if (!changes.empty) dispatch(state.update({ changes, userEvent: 'format' }));
    return true;
  };
}
