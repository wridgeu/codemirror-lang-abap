// ABAP documents with marks in them, and what the editor finds at those marks.
import assert from 'node:assert/strict';

import {
  type Completion,
  CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from '@codemirror/autocomplete';
import type { EditorState, Extension } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { abap, type AbapSchema } from 'codemirror-lang-abap';

import { abapCompletion } from '../src/complete.ts';
import { nameFrom } from '../src/nodes.ts';
import { declarationOf, nameAt, occurrences } from '../src/references.ts';
import { parsed } from './parsed.ts';

/** The state of `source` without its cursor mark `§`, and where the mark was. */
export function at(source: string, extensions?: Extension): { state: EditorState; pos: number } {
  const pos = source.indexOf('§');
  assert.ok(pos >= 0, 'a cursor mark');
  return { state: parsed(source.replace('§', ''), extensions), pos };
}

/** What completion offers at the mark. */
export function complete(source: string): CompletionResult | null {
  const { state, pos } = at(source);
  return abapCompletion(new CompletionContext(state, pos, true)) as CompletionResult | null;
}

/** What all completion sources of `abap({ schema })` offer at the mark. */
export function completeWith(schema: AbapSchema, source: string, explicit = true): Completion[] {
  const { state, pos } = at(source, abap({ schema }));
  const context = new CompletionContext(state, pos, explicit);
  return state.languageDataAt<CompletionSource>('autocomplete', pos).flatMap((ask) => {
    const result = ask(context);
    assert.ok(!result || !('then' in result), 'the test must await asynchronous completions');
    return result ? Array.from(result.options) : [];
  });
}

/** The labels completion offers at the mark. */
export const labels = (source: string): string[] | null =>
  complete(source)?.options.map((o) => o.label) ?? null;

/** The labels of the declared names completion offers at the mark (not keywords or types). */
export const names = (source: string): string[] =>
  complete(source)
    ?.options.filter((o) => o.boost === 1)
    .map((o) => o.label) ?? [];

/** The labels and types completion offers at the mark, as `label:type`. */
export const options = (source: string): string[] | null =>
  complete(source)?.options.map((o) => `${o.label}:${o.type}`) ?? null;

/** `code` in the method `run` of a class `lcl` that declares `members` in its public section. */
export const inMethod = (members: string, code: string): string[] => [
  'CLASS lcl DEFINITION.',
  '  PUBLIC SECTION.',
  `    ${members}`,
  'ENDCLASS.',
  'CLASS lcl IMPLEMENTATION.',
  '  METHOD run.',
  `    ${code}`,
  '  ENDMETHOD.',
  'ENDCLASS.',
];

/** The document of `state` with the names that refer to what `node` does marked, see linked. */
function withMarks(state: EditorState, node: SyntaxNode): string {
  const declaration = declarationOf(state, node);
  let text = '';
  let end = 0;
  for (const name of occurrences(state, node)) {
    const from = nameFrom(name, state.doc);
    const [open, close] = name.from === declaration?.from ? '«»' : '‹›';
    text += `${state.sliceDoc(end, from)}${open}${state.sliceDoc(from, name.to)}${close}`;
    end = name.to;
  }
  return text + state.sliceDoc(end);
}

/** Checks the marks of one document, see linked. */
function checkMarks(marked: string): void {
  const parts = marked.split(/[«»‹›]/u);
  const state = parsed(parts.join(''));
  let pos = 0;
  for (const [i, part] of parts.entries()) {
    if (i % 2) {
      const node = nameAt(state, pos + 1);
      assert.ok(node, `a name at ${pos}: ${part}`);
      assert.equal(withMarks(state, node), marked);
    }
    pos += part.length;
  }
  assert.ok(parts.length > 1, 'a marked name');
}

/**
 * Checks that the marked names of the document `lines`, and no others, refer to the same thing:
 * `«x»` marks its declaration, `‹x›` the other places that name it. Each has to find all of them,
 * also with a comment between any two tokens.
 */
export function linked(...lines: string[]): void {
  const marked = lines.join('\n');
  checkMarks(marked);
  // A blank in a literal, a template or native SQL stands between no two tokens.
  if (!/['`|"*]|exec sql|database/iu.test(marked))
    checkMarks(marked.replaceAll(/ +(?=\S)/gu, ' "c\n'));
}
