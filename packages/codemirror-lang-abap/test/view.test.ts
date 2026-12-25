// The editor extensions in a real EditorView, on happy-dom's document. It has no layout: the
// view's viewport stays at the document's start.
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';

import { sql } from '@codemirror/lang-sql';
import { ensureSyntaxTree, forceParsing } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { activateHover, EditorView, hasHoverTooltips, keymap } from '@codemirror/view';

import { declarationTooltip } from '../src/hover.ts';
import { abap, abapHover, abapOccurrences } from '../src/index.ts';
import { abapWithSql } from '../src/sql.ts';
import { parent } from './dom.ts';

/** An editor on `doc` with the cursor at `cursor`, its document parsed; destroyed on teardown. */
function editor(
  t: TestContext,
  doc: string,
  cursor: number,
  extensions: Extension = [],
): EditorView {
  const created = EditorState.create({ doc, selection: { anchor: cursor }, extensions });
  // A new state parses for at most 20 ms, which a busy machine may not give a small document.
  assert.ok(ensureSyntaxTree(created, created.doc.length, 5000));
  const state = created.update({}).state;
  const view = new EditorView({ state, parent });
  t.after(() => view.destroy());
  return view;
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

  it('marks the occurrences of the name at the cursor', (t) => {
    const view = editor(t, doc, doc.indexOf('lv ='), extensions);
    assert.deepEqual(marked(view), each(doc, 'lv'));
  });

  it('follows the cursor, and marks nothing on a keyword or for a selection', (t) => {
    const view = editor(t, doc, doc.indexOf('lv ='), extensions);
    view.dispatch({ selection: { anchor: doc.indexOf('other') + 1 } });
    assert.deepEqual(marked(view), each(doc, 'other'));
    view.dispatch({ selection: { anchor: 1 } });
    assert.deepEqual(marked(view), []);
    view.dispatch({ selection: { anchor: doc.indexOf('lv ='), head: doc.indexOf('lv =') + 2 } });
    assert.deepEqual(marked(view), []);
  });

  it('marks again when the document changes', (t) => {
    const view = editor(t, doc, doc.indexOf('lv ='), extensions);
    const insert = '\nWRITE lv.';
    view.dispatch({ changes: { from: doc.length, insert } });
    const changed = doc + insert;
    assert.equal(view.state.doc.toString(), changed);
    assert.deepEqual(marked(view), each(changed, 'lv'));
  });

  it('marks only what the editor shows', (t) => {
    const long = `DATA lv TYPE i.\n${'lv = lv + 1.\n'.repeat(5000)}WRITE lv.`;
    const view = editor(t, long, 5, extensions);
    const shown = view.visibleRanges.at(-1)?.to ?? 0;
    assert.ok(shown > 0 && shown < long.length / 2, `${shown}`);
    assert.deepEqual(marked(view), each(long.slice(0, shown), 'lv'));
    // With the cursor on the name at the end, out of view, the marks stay in what the editor shows.
    view.dispatch({ selection: { anchor: long.lastIndexOf('lv') } });
    assert.deepEqual(marked(view), each(long.slice(0, shown), 'lv'));
    // Scrolling there shows them.
    view.dispatch({ effects: EditorView.scrollIntoView(long.length) });
    const { from } = view.visibleRanges.at(-1)!;
    assert.ok(from > shown, `${from}`);
    const atEnd = marked(view).filter((range) => Number(range.split('-')[0]) >= from);
    assert.deepEqual(atEnd, each(long, 'lv', from));
  });

  it('marks once the document is parsed', (t) => {
    // A clock on which each step of the parser takes 100 ms: a new state gives up on the first.
    let now = 0;
    const clock = t.mock.method(Date, 'now', () => (now += 100));
    const state = EditorState.create({ doc, selection: { anchor: 5 }, extensions });
    clock.mock.restore();
    const view = new EditorView({ state, parent });
    t.after(() => view.destroy());
    assert.deepEqual(marked(view), []);
    assert.ok(forceParsing(view, doc.length, 5000));
    assert.deepEqual(marked(view), each(doc, 'lv'));
  });
});

it('styles the marks in light and dark editors and the hover text as code', () => {
  const state = EditorState.create({ extensions: [abapOccurrences(), abapHover()] });
  const rules = state.facet(EditorView.styleModule).map((module) => module.getRules());
  const css = rules.join('\n');
  assert.equal(css.match(/ \.cm-abap-occurrence \{background-color: #\w{8};\}/gu)?.length, 2, css);
  // Aligned blanks in the declaration stay.
  assert.match(css, / \.cm-abap-hover \{.*font-family: monospace; white-space: pre;\}/u);
});

describe('abapHover in an editor', () => {
  const doc = 'DATA lv TYPE i. " the counter\nlv = 1.';

  it('shows the declaration line of the name under the pointer', (t) => {
    const view = editor(t, doc, 0, [abap(), abapHover()]);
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
  });

  it('registers the tooltip as the hover source', (t) => {
    const view = editor(t, doc, 0, [abap(), abapHover()]);
    activateHover(view, doc.lastIndexOf('lv') + 1, 1);
    assert.ok(hasHoverTooltips(view.state));
    const shown = view.dom.querySelector('.cm-abap-hover');
    assert.equal(shown?.textContent, 'DATA lv TYPE i. " the counter');
    view.dispatch({ changes: { from: doc.length, insert: '\nWRITE lv.' } });
    assert.equal(hasHoverTooltips(view.state), false);
    assert.equal(view.dom.querySelector('.cm-abap-hover'), null);
  });
});

it('Mod-/ removes an ABAP star comment and preserves a SQL wildcard in the same editor', (t) => {
  const doc = [
    '* note',
    'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
    'SELECT',
    '*',
    'FROM t;',
    'ENDMETHOD.',
  ].join('\n');
  for (const [support, handled] of [
    [abap(), true],
    [abapWithSql(sql()), false],
  ] as const) {
    const view = editor(t, doc, doc.lastIndexOf('*'), support);
    const toggle = view.state
      .facet(keymap)
      .flat()
      .find((binding) => binding.key === 'Mod-/')?.run;
    assert.ok(toggle);
    assert.equal(toggle(view), handled);
    assert.equal(view.state.doc.toString(), doc);
    view.dispatch({ selection: { anchor: 0 } });
    assert.equal(toggle(view), true);
    assert.equal(view.state.doc.toString(), doc.slice(1));
  }
});
