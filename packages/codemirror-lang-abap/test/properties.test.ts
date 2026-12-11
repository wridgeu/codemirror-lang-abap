import assert from 'node:assert/strict';
import { it } from 'node:test';

import { ensureSyntaxTree, foldable, getIndentation, matchBrackets } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import * as fc from 'fast-check';

import { abapSource } from '../../lezer-abap/test/arbitraries.ts';
import { abap } from '../src/index.ts';

/** Each line's fold range lies after the line and inside the document; its indentation is valid. */
function checkLines(state: EditorState): void {
  const length = state.doc.length;
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    const range = foldable(state, line.from, line.to);
    if (range) assert.ok(line.to <= range.from && range.from < range.to && range.to <= length);
    const indent = getIndentation(state, line.from);
    assert.ok(indent === null || indent >= 0);
  }
}

/** Keyword matches found from every 7th position, both directions, lie inside the document. */
function checkMatches(state: EditorState): void {
  const length = state.doc.length;
  for (let pos = 0; pos <= length; pos += 7) {
    for (const dir of [1, -1] as const) {
      const match = matchBrackets(state, pos, dir);
      if (match?.end) assert.ok(match.end.from >= 0 && match.end.to <= length);
    }
  }
}

it('folds, indents and matches keywords on any input within the document', () => {
  fc.assert(
    fc.property(abapSource(40), (doc) => {
      const state = EditorState.create({ doc, extensions: abap() });
      ensureSyntaxTree(state, doc.length, 5000);
      const parsed = state.update({}).state;
      checkLines(parsed);
      checkMatches(parsed);
    }),
    { numRuns: 150 },
  );
});
