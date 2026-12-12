// The editor extensions in a real EditorView, on happy-dom's document. It has no layout: the
// view's viewport stays at the document's start.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { activateHover, EditorView, hasHoverTooltips } from '@codemirror/view';
import { Window } from 'happy-dom';

import { declarationTooltip } from '../src/hover.ts';
import { abap, abapHover, abapOccurrences } from '../src/index.ts';

const window = new Window();
// The globals EditorView reads; each test file runs in a process of its own.
Object.assign(globalThis, {
  window,
  document: window.document,
  MutationObserver: window.MutationObserver,
});
after(() => window.happyDOM.close());

/** An editor on `doc` with the cursor at `cursor`, its document parsed. */
function editor(doc: string, cursor: number, extensions: Extension = []): EditorView {
  const created = EditorState.create({ doc, selection: { anchor: cursor }, extensions });
  // A new state parses for at most 20 ms, which a busy machine may not give a small document.
  ensureSyntaxTree(created, doc.length, 5000);
  const state = created.update({}).state;
  return new EditorView({ state, parent: window.document.body as unknown as HTMLElement });
}

/** The ranges the occurrence marks cover, as `from-to`. */
function marked(view: EditorView): string[] {
  return [...view.dom.querySelectorAll('.cm-abap-occurrence')].map((el) => {
    const from = view.posAtDOM(el);
    return `${from}-${from + (el.textContent ?? '').length}`;
  });
}

/** The ranges of each `word` in `doc` from `start` on, as `from-to`. */
const each = (doc: string, word: string, start = 0) =>
  [...doc.matchAll(new RegExp(`\\b${word}\\b`, 'gu'))]
    .filter((m) => m.index >= start)
    .map((m) => `${m.index}-${m.index + word.length}`);

describe('abapOccurrences in an editor', () => {
  const doc = 'DATA lv TYPE i.\nDATA other TYPE i.\nlv = lv + other.';
  const extensions = [abap(), abapOccurrences()];

  it('marks the occurrences of the name at the cursor', () => {
    const view = editor(doc, doc.indexOf('lv ='), extensions);
    assert.deepEqual(marked(view), each(doc, 'lv'));
    view.destroy();
  });

  it('follows the cursor, and marks nothing on a keyword or for a selection', () => {
    const view = editor(doc, doc.indexOf('lv ='), extensions);
    view.dispatch({ selection: { anchor: doc.indexOf('other') + 1 } });
    assert.deepEqual(marked(view), each(doc, 'other'));
    view.dispatch({ selection: { anchor: 1 } });
    assert.deepEqual(marked(view), []);
    view.dispatch({ selection: { anchor: doc.indexOf('lv ='), head: doc.indexOf('lv =') + 2 } });
    assert.deepEqual(marked(view), []);
    view.destroy();
  });

  it('marks again when the document changes', () => {
    const view = editor(doc, doc.indexOf('lv ='), extensions);
    view.dispatch({ changes: { from: doc.length, insert: '\nWRITE lv.' } });
    const changed = view.state.doc.toString();
    assert.deepEqual(marked(view), each(changed, 'lv'));
    view.destroy();
  });

  it('marks only what the editor shows', () => {
    const long = `DATA lv TYPE i.\n${'lv = lv + 1.\n'.repeat(5000)}WRITE lv.`;
    const view = editor(long, 5, extensions);
    const shown = view.visibleRanges.at(-1)?.to ?? 0;
    assert.ok(shown > 0 && shown < long.length / 2, `${shown}`);
    assert.deepEqual(marked(view), each(long.slice(0, shown), 'lv'));
    // With the cursor on the name at the end, out of view, the marks stay in what the editor shows.
    view.dispatch({ selection: { anchor: long.lastIndexOf('lv') } });
    assert.deepEqual(marked(view), each(long.slice(0, shown), 'lv'));
    view.destroy();
  });
});

describe('abapHover in an editor', () => {
  const doc = 'DATA lv TYPE i. " the counter\nlv = 1.';

  it('shows the declaration line of the name under the pointer', () => {
    const view = editor(doc, 0, [abap(), abapHover()]);
    const pos = doc.lastIndexOf('lv') + 1;
    const tooltip = declarationTooltip(view, pos);
    assert.deepEqual(tooltip && [tooltip.pos, tooltip.end, tooltip.above], [
      pos - 1,
      pos + 1,
      true,
    ]);
    const { dom } = tooltip?.create(view) ?? {};
    assert.equal(dom?.className, 'cm-abap-hover');
    assert.equal(dom?.textContent, 'DATA lv TYPE i. " the counter');
    assert.equal(dom?.title, 'Line 1');
    assert.equal(declarationTooltip(view, 1), null);
    view.destroy();
  });

  it('registers the tooltip as the hover source', () => {
    const view = editor(doc, 0, [abap(), abapHover()]);
    activateHover(view, doc.lastIndexOf('lv') + 1, 1);
    assert.ok(hasHoverTooltips(view.state));
    const shown = view.dom.querySelector('.cm-abap-hover');
    assert.equal(shown?.textContent, 'DATA lv TYPE i. " the counter');
    view.destroy();
  });
});
