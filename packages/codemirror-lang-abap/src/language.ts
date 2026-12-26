import {
  bracketMatchingHandle,
  ensureSyntaxTree,
  foldNodeProp,
  getIndentation,
  IndentContext,
  indentNodeProp,
  indentUnit,
  LRLanguage,
  type TreeIndentContext,
} from '@codemirror/language';
import { EditorState, Text } from '@codemirror/state';
import { NodeProp, type NodeType, type SyntaxNode } from '@lezer/common';
import type { LRParser } from '@lezer/lr';
import { parser } from 'lezer-abap';

import { closer, CLOSERS, openEnded } from './blocks.ts';
import { indentFor, reindentOnInput, textStart } from './indent.ts';
import { kept } from './kept.ts';
import { fastCopyParser } from './nodes.ts';

// The opening keyword sits in the block's BlockHeader while the closer is the header's sibling, and
// bracket matching scans siblings: the header carries the pairing and hands over its keyword.
const closedBy = { BlockHeader: [...CLOSERS], BEGIN: ['END'] };
const openedBy: Record<string, string[]> = {
  ...Object.fromEntries([...CLOSERS].map((close) => [close, ['BlockHeader']])),
  END: ['BEGIN'],
};

/** A range to fold, or null, as foldNodeProp functions return it. */
type Fold = (node: SyntaxNode, state: EditorState) => { from: number; to: number } | null;

/**
 * The range from the end of the first line of `node` to `to`. (foldable() drops one that ends on
 * that line: what stands on one line does not fold.)
 */
const foldTo = (node: SyntaxNode, state: EditorState, to: number) => ({
  from: state.doc.lineAt(node.from).to,
  to,
});

/** Blocks fold to their closing keyword, and not while they have none. */
const foldBlock: Fold = (node, state) => {
  const end = closer(node);
  return end && foldTo(node, state, end.from);
};

/** Brackets fold to the `)`, or to the empty node in its place while they are unclosed. */
const foldGroup: Fold = (node, state) => foldTo(node, state, node.lastChild!.from);

/**
 * Branches, sections and report events have no closing keyword: they fold to the end of their last
 * statement.
 */
const foldOpen: Fold = (node, state) => foldTo(node, state, node.to);

/** The fold function of a node type, for the types that fold. */
function foldFor(type: NodeType): Fold | undefined {
  if (openEnded(type.name)) {
    return foldOpen;
  }
  // A multi-line `VALUE #( ... )` or argument list folds inside its brackets.
  if (type.name === 'ParenGroup') {
    return foldGroup;
  }
  return type.name.endsWith('Block') ? foldBlock : undefined;
}

/**
 * The body of a macro as the body of a loop, to indent its lines. The syntax tree holds bare tokens
 * there, as a macro may be a fragment of any code; in a loop, AT LAST opens a block too.
 */
function asLoop(state: EditorState, macro: SyntaxNode): { code: EditorState; offset: number } {
  const { from: offset } = state.doc.lineAt(macro.from);
  const from = macro.firstChild!.to;
  // As wide as the DEFINE statement, so what shares its line keeps its column.
  const loop = state.doc.sliceString(offset, macro.from) + 'LOOP.'.padEnd(from - macro.from);
  const body = state.doc.sliceString(from, closer(macro)?.from);
  // A parameter may stand for any part of the code. Read as part of a name it breaks no statement.
  const text = `${loop}${body.replaceAll(/&(?=\d)/gu, '_')}\nENDLOOP.`;
  const code = EditorState.create({
    doc: Text.of(text.split('\n')),
    extensions: [
      abapLanguage,
      indentUnit.of(state.facet(indentUnit)),
      EditorState.tabSize.of(state.tabSize),
    ],
  });
  ensureSyntaxTree(code, code.doc.length, Number.POSITIVE_INFINITY);
  // The state shows the parsed tree from its next update on.
  return { code: code.update({}).state, offset };
}

// By the start of the macro: reindenting asks for each line of a macro in the same state.
const loops = new WeakMap<EditorState, Map<number, ReturnType<typeof asLoop>>>();

/** The lines of a macro: as the same lines in a loop, one level in at least. */
function macroIndent(cx: TreeIndentContext): number | null {
  const { state, node: macro, pos } = cx;
  if (closer(macro)?.from === textStart(cx)) {
    return cx.baseIndent;
  }
  const { code, offset } = kept(
    kept(loops, state, () => new Map()),
    macro.from,
    () => asLoop(state, macro),
  );
  const inLoop = new IndentContext(code, {
    ...(cx.simulatedBreak !== null && {
      simulateBreak: cx.simulatedBreak - offset,
      simulateDoubleBreak: cx.textAfter === '',
    }),
    overrideIndentation: (line) => cx.lineIndent(line + offset),
  });
  const indent = getIndentation(inLoop, pos - offset);
  // The closer or branch of a block another macro opens is still inside this macro.
  return indent === null ? null : Math.max(indent, cx.baseIndent + cx.unit);
}

const language = LRLanguage.define({
  name: 'abap',
  parser: parser.configure({
    // Smaller leaf buffers let an edit reuse more of the old tree: a keystroke then reparses
    // about one statement instead of a whole method or class.
    bufferLength: 128,
    props: [
      foldNodeProp.add(foldFor),
      indentNodeProp.add((type) => (type.name === 'DefineBlock' ? macroIndent : indentFor(type))),
      // Branch and event headers have no closer of their own: no handle, so no mismatch mark.
      bracketMatchingHandle.add({
        BlockHeader: (node) => (node.parent && closer(node.parent) ? node.firstChild : null),
      }),
      NodeProp.closedBy.add(closedBy),
      NodeProp.openedBy.add(openedBy),
    ],
  }),
  languageData: {
    // `"` comments work at any column (`*` only at column 1), so `"` is never auto-closed.
    commentTokens: { line: '"' },
    closeBrackets: { brackets: ['(', '[', '{', "'", '`', '|'] },
    // SAP namespaces (/scwm/cl_x), RAP names (%control) and `$` names are one word.
    wordChars: '/%$',
    indentOnInput: reindentOnInput,
  },
});
// `parser` is read-only in the types; the copy is the same parser, so it is replaced in place.
(language as { parser: LRParser }).parser = fastCopyParser(language.parser);

/**
 * The ABAP CodeMirror `LRLanguage` (syntax tree, highlighting, folding, indentation, and
 * keyword-pair matching). Pass `abap()` to an editor for full language support including completion.
 */
export const abapLanguage: LRLanguage = language;
