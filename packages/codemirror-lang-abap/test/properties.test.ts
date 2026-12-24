import assert from 'node:assert/strict';
import { it } from 'node:test';

import { foldable, getIndentation, matchBrackets } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import * as fc from 'fast-check';

import { abapSource } from '../../lezer-abap/test/arbitraries.ts';
import { parsed } from './parsed.ts';

const block = 'IF x.\n  WRITE x.\nENDIF.';

/** Each line's fold range lies after the line and inside the document; its indentation is valid. */
function checkLines(state: EditorState, example: boolean): void {
  const length = state.doc.length;
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    const range = foldable(state, line.from, line.to);
    if (example && n === 1) assert.deepEqual(range, { from: 5, to: 17 });
    if (range) assert.ok(line.to <= range.from && range.from < range.to && range.to <= length);
    const indent = getIndentation(state, line.from);
    if (example && n === 2) assert.equal(indent, 2);
    assert.ok(indent === null || (Number.isInteger(indent) && indent >= 0));
  }
}

/** Keyword matches found from every 7th position, both directions, lie inside the document. */
function checkMatches(state: EditorState, example: boolean): void {
  const length = state.doc.length;
  for (let pos = 0; pos <= length; pos += 7) {
    for (const dir of [1, -1] as const) {
      const match = matchBrackets(state, pos, dir);
      if (example && pos === 0 && dir === 1) {
        assert.equal(match?.matched, true);
        assert.deepEqual(match?.end, { from: 17, to: 22 });
      }
      for (const range of [match?.start, match?.end]) {
        assert.ok(!range || (range.from >= 0 && range.from < range.to && range.to <= length));
      }
    }
  }
}

it('folds, indents and matches keywords on any input within the document', () => {
  fc.assert(
    fc.property(abapSource(40), (doc) => {
      const state = parsed(doc);
      checkLines(state, doc === block);
      checkMatches(state, doc === block);
    }),
    { numRuns: 150, examples: [[block]] },
  );
});
