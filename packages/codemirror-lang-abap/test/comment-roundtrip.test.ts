import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';

import { toggleComment } from '@codemirror/commands';
import { sql } from '@codemirror/lang-sql';
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, type Transaction } from '@codemirror/state';
import { type EditorView, keymap } from '@codemirror/view';
import { abap } from 'codemirror-lang-abap';
import { abapWithSql } from 'codemirror-lang-abap/sql';
import * as fc from 'fast-check';

import { parsed } from './parsed.ts';

const blocks = [
  ['METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.', 'ENDMETHOD.'],
  ['EXEC SQL.', 'ENDEXEC.'],
  // A star before any line of the header takes the body out of SQL.
  ['METHOD m\n  BY DATABASE PROCEDURE\n  FOR HDB LANGUAGE SQLSCRIPT.', 'ENDMETHOD.'],
  ['EXEC\n  SQL.', 'ENDEXEC.'],
] as const;

const bodies = [
  'SELECT\n* FROM t;',
  'SELECT price\n* 2 AS total\nFROM t;',
  'SELECT a\n, b\nFROM t;',
  '/* note\nx\n*/\nSELECT 1 FROM t;',
  'SELECT\n*\nFROM t;',
  'SELECT a\n  FROM t;\nSELECT b\n  FROM u;',
];

function press(state: EditorState) {
  const run = state
    .facet(keymap)
    .flat()
    .find((b) => b.key === 'Mod-/')?.run;
  assert.ok(run);
  let current = state;
  const view = {
    get state() {
      return current;
    },
    dispatch: (tr: Transaction) => {
      current = tr.state;
    },
  } as unknown as EditorView;
  if (!run(view)) toggleComment(view);
  return current;
}

function* selections(state: EditorState) {
  for (let i = 1; i <= state.doc.lines; i++) {
    for (let j = i; j <= state.doc.lines; j++) {
      yield EditorSelection.single(state.doc.line(i).from, state.doc.line(j).to);
    }
  }
}

function* documents() {
  for (const [header, closer] of blocks) {
    for (const mounted of [false, true]) {
      const language = mounted ? abapWithSql(sql()) : abap();
      for (const body of bodies) {
        const state = parsed([header, body, closer].join('\n'), language);
        yield { state, headerLines: header.split('\n').length };
      }
    }
  }
}

// The fixture supplies the boundaries independently of the parser. An edit must
// preserve the full original text and use the syntax of the destination language.
function checkFirstEdit(
  before: EditorState,
  after: EditorState,
  headerLines: number,
  openComment = false,
) {
  const range = before.selection.main;
  const first = before.doc.lineAt(range.from).number;
  const last = before.doc.lineAt(range.to).number;
  assert.equal(after.doc.lines, before.doc.lines);
  const hasHeader = first <= headerLines;
  const unchanged = before.doc.eq(after.doc);
  if (unchanged) {
    assert.ok(
      before
        .sliceDoc(before.doc.line(first).from, before.doc.line(last).to)
        .split('\n')
        .every((line) => line.startsWith('*')),
      before.sliceDoc(range.from, range.to),
    );
  }
  for (let n = 1; n <= before.doc.lines; n++) {
    const original = before.doc.line(n).text;
    const actual = after.doc.line(n).text;
    if (n < first || n > last || unchanged || !original.trim()) {
      assert.equal(actual, original);
    } else if (!hasHeader && n === before.doc.lines && openComment) {
      assert.ok([`*${original}`, `-- ${original}`].includes(actual));
    } else if (hasHeader || n === before.doc.lines) {
      assert.equal(actual, `*${original}`);
    } else {
      // A mounted language can insert its marker after shared indentation.
      const marker = actual.indexOf('-- ');
      assert.ok(
        marker >= 0 && !actual.slice(0, marker).trim(),
        JSON.stringify([before.doc.toString(), first, last, n, actual]),
      );
      assert.equal(actual.slice(0, marker) + actual.slice(marker + 3), original);
    }
  }
}

/** A key gives up on a parse that takes too long: on a busy machine none does here. */
const stopClock = (t: TestContext) => t.mock.timers.enable({ apis: ['Date'] });

it('restores every SQL line range after two Mod-/ presses with the mapped selection', (t) => {
  stopClock(t);
  let changed = 0,
    checked = 0;
  for (const { state, headerLines } of documents()) {
    for (const selection of selections(state)) {
      const initial = state.update({ selection }).state;
      const once = press(initial);
      checkFirstEdit(initial, once, headerLines);
      checked++;
      if (!once.doc.eq(state.doc)) changed++;
      const twice = press(once);
      assert.equal(twice.doc.toString(), state.doc.toString(), once.doc.toString());
    }
  }
  t.diagnostic(`${checked} selections, ${changed} edits`);
});

it('preserves generated SQL across line ranges, cursor positions and fresh parses', (t) => {
  stopClock(t);
  const expression = fc.constantFrom(
    '* FROM t;',
    '* 2 AS subtotal',
    '*/',
    '/* note',
    ', b',
    'FROM t;',
    '  WHERE id = 1;',
    'price / 2',
    'SELECT id',
    '   SELECT 1',
    "SELECT 'ä'",
  );
  const cases = fc.record({
    block: fc.constantFrom(...blocks),
    mounted: fc.boolean(),
    body: fc.array(expression, { minLength: 1, maxLength: 6 }),
    a: fc.nat(),
    b: fc.nat(),
    reverse: fc.boolean(),
  });
  fc.assert(
    fc.property(cases, ({ block: [header, closer], mounted, body, a, b, reverse }) => {
      const support = mounted ? abapWithSql(sql()) : abap();
      const doc = [header, ...body, closer].join('\n');
      const state = parsed(doc, support);
      const from = state.doc.line(1 + Math.min(a % state.doc.lines, b % state.doc.lines));
      const to = state.doc.line(1 + Math.max(a % state.doc.lines, b % state.doc.lines));
      const start = from.from + (a % from.length);
      const end = to.to - (b % to.length);
      const selection = reverse
        ? EditorSelection.single(end, start)
        : EditorSelection.single(start, end);
      const initial = state.update({ selection }).state;
      const once = press(initial);
      // Unmatched block comments can legitimately hide the closer. Still require lossless edits.
      checkFirstEdit(initial, once, header.split('\n').length, body.includes('/* note'));
      const fresh = parsed(once.doc.toString(), support).update({
        selection: once.selection,
      }).state;
      assert.equal(press(fresh).doc.toString(), doc);
      assert.equal(press(once).doc.toString(), doc);
    }),
    { numRuns: 2500, seed: 137 },
  );
});

it('comments a blank line of SQL as SQL, also where the closer is still missing', (t) => {
  stopClock(t);
  for (const [header, closer] of blocks) {
    for (const support of [abap(), abapWithSql(sql())]) {
      for (const after of [`\nSELECT 2;\n${closer}`, `\n${closer}`, '']) {
        const before = `${header}\nSELECT 1;\n`;
        const state = parsed(before + after, support).update({
          selection: EditorSelection.single(before.length),
        }).state;
        const once = press(state);
        // `" ` would open a name here, and the text up to the next quote be part of it.
        assert.equal(once.doc.toString(), `${before}-- ${after}`);
        assert.equal(press(once).doc.toString(), before + after);
      }
    }
  }
});

it('reads a starred line below a closer without its period as ABAP', () => {
  const doc = 'EXEC SQL.\nSELECT 1\nENDEXEC\n* note';
  for (const support of [abap(), abapWithSql(sql())]) {
    const state = parsed(doc, support).update({
      selection: EditorSelection.single(doc.indexOf('SELECT'), doc.length),
    }).state;
    const once = press(state);
    assert.equal(once.doc.toString(), 'EXEC SQL.\n-- SELECT 1\n*ENDEXEC\n** note');
    assert.equal(press(once).doc.toString(), doc);
  }
});

it('preserves multiplication of a quoted SQL identifier', () => {
  for (const [header, closer] of blocks) {
    const doc = [header, 'SELECT price', '* "factor" AS total FROM t;', closer].join('\n');
    const state = parsed(doc, abap()).update({
      selection: EditorSelection.single(doc.indexOf('*')),
    }).state;
    assert.equal(press(state).doc.toString(), doc);
  }
});

it('restores every SQL closer without stripping unprefixed body text', () => {
  for (const [header, closer] of blocks) {
    for (const support of [abap(), abapWithSql(sql())]) {
      const body = 'SELECT price\n* 2 AS total FROM t;';
      const doc = [header, body, `*${closer}`].join('\n');
      const initial = parsed(doc, support).update({
        selection: EditorSelection.single(header.length + 1, doc.length),
      }).state;
      assert.equal(press(initial).doc.toString(), [header, body, closer].join('\n'));
    }
  }
});

it('comments embedded SQL as SQL where the editor has not parsed that far', (t) => {
  stopClock(t);
  const lines = 'WRITE x.\n'.repeat(400);
  const state = EditorState.create({
    doc: `${lines}EXEC SQL.\nSELECT 1\nENDEXEC.`,
    selection: { anchor: lines.length + 'EXEC SQL.\n'.length },
    extensions: abapWithSql(sql()),
  });
  assert.ok(syntaxTree(state).length < state.doc.length);
  assert.equal(press(state).sliceDoc(lines.length), 'EXEC SQL.\n-- SELECT 1\nENDEXEC.');
});
