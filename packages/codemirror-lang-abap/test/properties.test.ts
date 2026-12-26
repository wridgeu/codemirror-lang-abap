import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext } from '@codemirror/autocomplete';
import { foldable, getIndentation, matchBrackets } from '@codemirror/language';
import type { EditorState, StateCommand, Transaction } from '@codemirror/state';
import type { Command, EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { abapOutline, type AbapOutlineEntry, prettyPrint } from 'codemirror-lang-abap';
import * as fc from 'fast-check';

import { abapSource } from '../../lezer-abap/test/arbitraries.ts';
import { insertNewlineCloseBlock } from '../src/commands.ts';
import { abapCompletion } from '../src/complete.ts';
import { nameFrom } from '../src/nodes.ts';
import { declarationOf, nameAt, occurrences } from '../src/references.ts';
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

/** `text` without what the commands may change: blanks and case. */
const bare = (text: string): string => text.replaceAll(/\s/gu, '').toLowerCase();

/** The text of the document after `command`. */
function textAfter(command: StateCommand | Command, state: EditorState): string {
  let next = state;
  const dispatch = (transaction: Transaction): void => {
    next = transaction.state;
  };
  command({ state, dispatch } as unknown as EditorView);
  return next.doc.toString();
}

/** Runs `check` on documents that are mostly unfinished. */
const always = (check: (state: EditorState) => void): void =>
  fc.assert(
    fc.property(abapSource(20), (doc) => check(parsed(doc))),
    { numRuns: 150 },
  );

describe('on any input', () => {
  it('names that refer to the same thing agree on it, and on where it is declared', () =>
    always((state) => {
      const spelled = (name: SyntaxNode): string =>
        state.sliceDoc(nameFrom(name, state.doc), name.to).toLowerCase();
      const alike = new Map<number, number[]>();
      for (let pos = 0; pos <= state.doc.length; pos++) {
        const name = nameAt(state, pos);
        if (!name || alike.has(name.from)) continue;
        assert.ok(name.from <= pos && pos <= name.to);
        const found = occurrences(state, name);
        assert.ok(found.every((other) => spelled(other) === spelled(name)));
        alike.set(
          name.from,
          Array.from(found, ({ from }) => from),
        );
        const declaration = declarationOf(state, name);
        if (declaration)
          assert.equal(declarationOf(state, declaration)?.from, declaration.from, spelled(name));
      }
      for (const [from, others] of alike) {
        assert.ok(others.includes(from));
        for (const other of others) assert.deepEqual(alike.get(other), others);
      }
    }));

  it('completion replaces text before the cursor', () =>
    always((state) => {
      for (let pos = 0; pos <= state.doc.length; pos += 3) {
        const result = abapCompletion(new CompletionContext(state, pos, true));
        assert.ok(!result || ('from' in result && result.from <= pos));
      }
    }));

  it('outline entries lie in the one around them', () =>
    always((state) => {
      const check = (entries: readonly AbapOutlineEntry[], from: number, to: number): void => {
        for (const entry of entries) {
          assert.ok(from <= entry.from && entry.from < entry.to && entry.to <= to);
          check(entry.children, entry.from, entry.to);
        }
      };
      check(abapOutline(state), 0, state.doc.length);
    }));

  it('pretty printing changes only blanks and case', () =>
    always((state) => {
      const pretty = textAfter(prettyPrint({ keywordCase: 'lower' }), state);
      assert.equal(bare(pretty), bare(state.doc.toString()));
    }));

  it('Enter adds only blanks and a closing keyword', () =>
    always((state) => {
      for (let pos = 0; pos <= state.doc.length; pos += 5) {
        const text = bare(
          textAfter(insertNewlineCloseBlock, state.update({ selection: { anchor: pos } }).state),
        );
        const before = bare(state.sliceDoc(0, pos));
        const after = bare(state.sliceDoc(pos));
        assert.ok(text.startsWith(before) && text.endsWith(after));
        assert.match(text.slice(before.length, text.length - after.length), /^(?:end[\w-]*\.)?$/u);
      }
    }));
});
