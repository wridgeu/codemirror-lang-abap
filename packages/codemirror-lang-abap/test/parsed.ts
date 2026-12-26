import assert from 'node:assert/strict';

import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { abap } from 'codemirror-lang-abap';

/** Finish parsing before the test runs. An update publishes the finished tree to the state. */
export function parsed(doc: string, extensions: Extension = abap()): EditorState {
  const state = EditorState.create({ doc, extensions });
  assert.ok(ensureSyntaxTree(state, doc.length, 5000), 'parse timed out');
  return state.update({}).state;
}
