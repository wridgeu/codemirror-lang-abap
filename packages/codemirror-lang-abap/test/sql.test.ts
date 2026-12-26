import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { toggleComment } from '@codemirror/commands';
import { PLSQL, sql } from '@codemirror/lang-sql';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { EditorSelection, EditorState, type Extension, type Transaction } from '@codemirror/state';
import { type EditorView, keymap } from '@codemirror/view';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { abapWithSql } from 'codemirror-lang-abap/sql';

import { abap, abapCompletion } from '../src/index.ts';
import { declarationOf, nameAt, occurrences } from '../src/references.ts';
import { parsed } from './parsed.ts';

/** The keys a state binds. */
const keys = (state: EditorState) =>
  state
    .facet(keymap)
    .flat()
    .map((b) => b.key);

/** The document after Mod-/ with `selection`, or null when the binding declines. */
function toggle(state: EditorState, selection: EditorSelection, fallback = false): string | null {
  const view = {
    state: state.update({ selection }).state,
    dispatch: (tr: Transaction) => {
      view.state = tr.state;
    },
  };
  const binding = state
    .facet(keymap)
    .flat()
    .find((b) => b.key === 'Mod-/');
  assert.ok(binding?.run, 'Mod-/ must be registered');
  if (binding.run(view as unknown as EditorView)) return view.state.doc.toString();
  if (fallback && toggleComment(view as unknown as EditorView)) return view.state.doc.toString();
  assert.ok(view.state.doc.eq(state.doc), 'declining the command must leave the document intact');
  return null;
}

function stateOf(doc: string, support: Extension = abapWithSql(sql({ dialect: PLSQL }))) {
  return parsed(doc, support);
}

/** The highlight classes of each word of `doc`, as `word:classes`, from `from` on. */
function words(state: EditorState, from: number, to: number): string[] {
  const out: string[] = [];
  const doc = state.doc.toString();
  highlightTree(syntaxTree(state), classHighlighter, (f, t, cls) => {
    if (f >= from && t <= to) out.push(`${doc.slice(f, t)}:${cls}`);
  });
  return out;
}

/** The line comment of the language each line of `doc` starts in: `--` in SQL, `"` in ABAP. */
function lineComments(doc: string): string {
  const state = stateOf(doc);
  const starts = Array.from({ length: state.doc.lines }, (_, i) => state.doc.line(i + 1).from);
  return starts
    .map((from) => state.languageDataAt<{ line: string }>('commentTokens', from, 1)[0]?.line)
    .join(' ');
}

const exec = 'EXEC SQL.\n  " note\n  SELECT name INTO :lv FROM users\nENDEXEC.\nIF a = 1. ENDIF.';
const amdpHeader = 'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.';
const amdp = [amdpHeader, '  lt = select id from "T" where x = 1;', 'ENDMETHOD.'].join('\n');

describe('abapWithSql', () => {
  it('preserves a SQL wildcard beyond the parsed prefix after completing the parse', (t) => {
    const doc = `${'WRITE x.\n'.repeat(500)}${amdpHeader}\nSELECT\n*\nFROM t;\nENDMETHOD.`;
    const star = doc.indexOf('*');
    t.mock.method(Date, 'now', () => 0);
    const state = EditorState.create({ doc, extensions: abap() });
    assert.ok(syntaxTree(state).length < star);
    assert.equal(toggle(state, EditorSelection.single(star), true), doc);
    assert.ok(syntaxTreeAvailable(state, star));
  });

  it('prevents the default quote fallback on opaque SQL lines', () => {
    for (const [header, closer] of [
      [amdpHeader, 'ENDMETHOD.'],
      ['EXEC SQL.', 'ENDEXEC.'],
    ] as const) {
      const doc = [header, '  SELECT 1 FROM dummy;', closer].join('\n');
      const selection = EditorSelection.single(doc.indexOf('SELECT'));
      const commented = doc.replace('  SELECT', '--   SELECT');
      assert.equal(toggle(stateOf(doc, abap()), selection, true), commented);
      assert.equal(toggle(stateOf(commented, abap()), selection, true), doc);
    }
  });

  it('defers adding and removing stars until the language is known', (t) => {
    const prefix = 'WRITE x.\n'.repeat(2000);
    let time = 0;
    let step = 100;
    t.mock.method(Date, 'now', () => (time += step));
    for (const tail of ['  WRITE y.', '* note']) {
      step = 100;
      const doc = prefix + tail;
      const state = EditorState.create({ doc, extensions: abap() });
      const result = toggle(state, EditorSelection.single(prefix.length), true);
      assert.equal(syntaxTreeAvailable(state, doc.length), false);
      assert.equal(result?.slice(prefix.length), tail);
      step = 0;
      const retry = toggle(state, EditorSelection.single(prefix.length), true);
      assert.equal(syntaxTreeAvailable(state, doc.length), true);
      assert.equal(retry?.slice(prefix.length), tail === '* note' ? ' note' : '*  WRITE y.');
    }
  });

  it('uses SQL on blank lines before the first statement and in empty methods', () => {
    for (const tail of ['ENDMETHOD.', 'SELECT 1;\nENDMETHOD.', '  ', '']) {
      const doc = `${amdpHeader}\n  \n${tail}`;
      const state = stateOf(doc);
      assert.equal(
        state.languageDataAt<{ line: string }>('commentTokens', state.doc.line(2).from + 1)[0]
          ?.line,
        '--',
      );
    }
  });

  it('keeps an unfinished header comment in ABAP and parses same-line SQL', () => {
    const header = `${amdpHeader} " note`;
    assert.deepEqual(stateOf(header).languageDataAt('commentTokens', header.length - 1), [
      { line: '"' },
    ]);
    const doc = `${amdpHeader} SELECT 1;\nENDMETHOD.`;
    const pos = doc.indexOf('SELECT') + 1;
    assert.equal(
      stateOf(doc).languageDataAt<{ line: string }>('commentTokens', pos)[0]?.line,
      '--',
    );
  });

  it('suppresses ABAP completions in opaque SQLScript', () => {
    for (const body of ['-- here', "SELECT 'here' FROM dummy;"]) {
      const doc = `${amdpHeader}\n${body}\nENDMETHOD.`;
      const state = stateOf(doc, abap());
      const header = abapCompletion(new CompletionContext(state, 'METHOD'.length, true));
      assert.ok(header && 'options' in header && header.options.length > 0);
      assert.ok(
        abapCompletion(new CompletionContext(state, doc.indexOf('here') + 4, true)) === null,
      );
    }
  });
  it('parses EXEC SQL bodies as SQL, without the ABAP comments', () => {
    const state = stateOf(exec);
    const body = words(state, exec.indexOf('" note'), exec.indexOf('ENDEXEC'));
    // `:` is SQL punctuation here, an ABAP chain colon outside.
    assert.deepEqual(body, [
      '" note:tok-comment',
      'SELECT:tok-keyword',
      'INTO:tok-keyword',
      '::tok-punctuation',
      'FROM:tok-keyword',
    ]);
    const sqlComments = { line: '--', block: { open: '/*', close: '*/' } };
    assert.deepEqual(state.languageDataAt('commentTokens', exec.indexOf('INTO')), [sqlComments]);
    assert.deepEqual(state.languageDataAt('commentTokens', exec.indexOf('note')), [{ line: '"' }]);
    // The ABAP around it stays ABAP.
    assert.equal(syntaxTree(state).resolveInner(exec.indexOf('ENDIF') + 1).name, 'ENDIF');
  });

  it('parses AMDP bodies as SQL', () => {
    const state = stateOf(amdp);
    const quoted = amdp.indexOf('"T"');
    assert.deepEqual(words(state, quoted, quoted + 3), ['"T":tok-string']);
    const node = syntaxTree(state).resolveInner(amdp.indexOf('select') + 1, 1);
    assert.equal(node.type.name, 'Keyword');
    assert.deepEqual(state.languageDataAt('commentTokens', 5), [{ line: '"' }]);
  });

  it('reads the indentation of the first AMDP body line as SQL', () => {
    const doc = [
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '    SELECT x FROM t;',
      '    SELECT y FROM t;',
      'ENDMETHOD.',
    ].join('\n');
    const state = stateOf(doc);
    const sqlComments = [{ line: '--', block: { open: '/*', close: '*/' } }];
    for (const line of [2, 3]) {
      const { from } = state.doc.line(line);
      assert.deepEqual(state.languageDataAt('commentTokens', from, 1), sqlComments, `${line}`);
    }
    assert.deepEqual(state.languageDataAt('commentTokens', 0), [{ line: '"' }]);
    // So Mod-/ leaves the line to SQL's toggleComment instead of putting a `*` before it.
    assert.equal(toggle(state, EditorSelection.single(doc.indexOf('x FROM') + 1)), null);
  });

  it('uses the language of each line after a delimiter changes and reverses the edit', () => {
    const multiple = EditorState.allowMultipleSelections.of(true);
    const state = stateOf(amdp, [abapWithSql(sql({ dialect: PLSQL })), multiple]);
    const body = amdp.indexOf('lt =');
    const end = amdp.indexOf('ENDMETHOD');
    const mixed = amdp.replace('METHOD m', '*METHOD m').replace('  lt', '*  lt');
    // The header line and a body line, in one range or in two.
    assert.equal(toggle(state, EditorSelection.single(0, body + 2)), mixed);
    const both = EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(body)]);
    assert.equal(toggle(state, both), mixed);
    // Both commented: the toggle takes both comments away again.
    const done = stateOf(mixed, [abapWithSql(sql({ dialect: PLSQL })), multiple]);
    const range = EditorSelection.single(0, mixed.indexOf('*  lt') + 4);
    assert.equal(toggle(done, range), amdp);
    // The same with the body line and ENDMETHOD, which keeps the body SQL until a later closer.
    const closer = amdp.replace('  lt', '--   lt').replace('ENDM', '*ENDM');
    assert.equal(toggle(state, EditorSelection.single(body, end + 2)), closer);
    const closed = stateOf(closer, [abapWithSql(sql({ dialect: PLSQL })), multiple]);
    assert.equal(toggle(closed, EditorSelection.single(body, closer.length)), amdp);
    // Ranges on ABAP lines alone get their `*`.
    const abapOnly = EditorSelection.create([
      EditorSelection.cursor(1),
      EditorSelection.cursor(end),
    ]);
    assert.equal(
      toggle(state, abapOnly),
      amdp.replace('METHOD', '*METHOD').replace('ENDM', '*ENDM'),
    );
  });

  it('leaves the `*` of the SQL itself, alone or with ABAP comment lines', () => {
    const star = [
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '  lt = select',
      '*',
      '  from "T";',
      'ENDMETHOD.',
      '* note',
    ].join('\n');
    const multiple = EditorState.allowMultipleSelections.of(true);
    const state = stateOf(star, [abapWithSql(sql({ dialect: PLSQL })), multiple]);
    const line = star.indexOf('\n*\n') + 1;
    assert.equal(toggle(state, EditorSelection.single(line)), null);
    // With an ABAP comment line, that one alone loses its `*`.
    const note = EditorSelection.cursor(star.length);
    const both = EditorSelection.create([EditorSelection.cursor(line), note]);
    assert.equal(toggle(state, both), star.replace('* note', ' note'));
  });

  it('does not star SQL lines on disjoint selections that leave SQL boundaries intact', () => {
    const doc = [
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '  select x from t;',
      'ENDMETHOD.',
      'WRITE lv.',
    ].join('\n');
    const multiple = EditorState.allowMultipleSelections.of(true);
    const state = stateOf(doc, [abapWithSql(sql({ dialect: PLSQL })), multiple]);
    const sel = EditorSelection.create([
      EditorSelection.cursor(doc.indexOf('select x')),
      EditorSelection.cursor(doc.indexOf('WRITE lv.')),
    ]);
    const once = toggle(state, sel);
    assert.equal(once, doc.replace('WRITE lv.', '*WRITE lv.'));
    const twice = toggle(stateOf(once!, [abapWithSql(sql({ dialect: PLSQL })), multiple]), sel);
    assert.equal(twice, doc);

    // Two AMDP methods: starring method 1 header + SQL leaves method 2 SQL untouched and round-trips.
    const twoMethods = [
      'METHOD m1 BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '  select 1 from t;',
      'ENDMETHOD.',
      'METHOD m2 BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
      '  select 2 from t;',
      'ENDMETHOD.',
    ].join('\n');
    const s2 = stateOf(twoMethods, [abapWithSql(sql({ dialect: PLSQL })), multiple]);
    const sel2 = EditorSelection.create([
      EditorSelection.cursor(0),
      EditorSelection.cursor(twoMethods.indexOf('select 1')),
      EditorSelection.cursor(twoMethods.indexOf('select 2')),
    ]);
    const starred2 = toggle(s2, sel2);
    assert.equal(
      starred2,
      twoMethods.replace('METHOD m1', '*METHOD m1').replace('  select 1', '*  select 1'),
    );
    const restored2 = toggle(
      stateOf(starred2!, [abapWithSql(sql({ dialect: PLSQL })), multiple]),
      sel2,
    );
    assert.equal(restored2, twoMethods);

    // Round-trip when cursors span method 1 body, method 1 ENDMETHOD., and method 2 body.
    const sel3 = EditorSelection.create([
      EditorSelection.cursor(twoMethods.indexOf('select 1')),
      EditorSelection.cursor(twoMethods.indexOf('ENDMETHOD.')),
      EditorSelection.cursor(twoMethods.indexOf('select 2')),
    ]);
    const starred3 = toggle(s2, sel3);
    assert.equal(
      starred3,
      twoMethods.replace('  select 1', '--   select 1').replace('ENDMETHOD.', '*ENDMETHOD.'),
    );
    const restored3 = toggle(
      stateOf(starred3!, [abapWithSql(sql({ dialect: PLSQL })), multiple]),
      EditorSelection.create([
        EditorSelection.cursor(starred3!.indexOf('select 1')),
        EditorSelection.cursor(starred3!.indexOf('*ENDMETHOD.')),
        EditorSelection.cursor(starred3!.indexOf('select 2')),
      ]),
    );
    assert.equal(restored3, twoMethods);

    // Round-trip when cursors span method 1 ENDMETHOD., method 2 SQL body, and trailing ABAP.
    const withAbap = `${twoMethods}\nWRITE lv.`;
    const s3 = stateOf(withAbap, [abapWithSql(sql({ dialect: PLSQL })), multiple]);
    const sel4 = EditorSelection.create([
      EditorSelection.cursor(withAbap.indexOf('ENDMETHOD.')),
      EditorSelection.cursor(withAbap.indexOf('select 2')),
      EditorSelection.cursor(withAbap.indexOf('WRITE lv.')),
    ]);
    const starred4 = toggle(s3, sel4);
    assert.equal(
      starred4,
      withAbap.replace('ENDMETHOD.', '*ENDMETHOD.').replace('WRITE lv.', '*WRITE lv.'),
    );
    const restored4 = toggle(
      stateOf(starred4!, [abapWithSql(sql({ dialect: PLSQL })), multiple]),
      EditorSelection.create([
        EditorSelection.cursor(starred4!.indexOf('*ENDMETHOD.')),
        EditorSelection.cursor(starred4!.indexOf('select 2')),
        EditorSelection.cursor(starred4!.indexOf('*WRITE lv.')),
      ]),
    );
    assert.equal(restored4, withAbap);
  });

  it('passes its configuration on to abap()', () => {
    assert.ok(keys(stateOf(exec)).includes('Enter'));
    const config = { closeBlocks: false, keywordCase: 'lower' } as const;
    const state = stateOf(exec, abapWithSql(sql({ dialect: PLSQL }), config));
    assert.ok(!keys(state).includes('Enter'));
    const at = exec.indexOf('IF');
    const [source] = state.languageDataAt<typeof abapCompletion>('autocomplete', at);
    const result = source?.(new CompletionContext(state, at, true)) as CompletionResult | null;
    assert.ok(result?.options.some((o) => o.label === 'endif'));
    assert.ok(!result?.options.some((o) => o.label === 'ENDIF'));
  });

  it('takes a language as well as a language support', () => {
    const state = stateOf(amdp, abapWithSql(sql({ dialect: PLSQL }).language));
    assert.equal(syntaxTree(state).resolveInner(amdp.indexOf('select') + 1, 1).name, 'Keyword');
  });

  it('completes ABAP outside the SQL and SQL inside', () => {
    const state = stateOf(exec);
    assert.deepEqual(state.languageDataAt('autocomplete', exec.indexOf('IF')), [abapCompletion]);
    const inside = state.languageDataAt('autocomplete', exec.indexOf('INTO'));
    assert.ok(inside.length > 0 && !inside.includes(abapCompletion));
  });

  it('reads only host variables in EXEC SQL as names, mounted or not', () => {
    const doc = 'DATA foo TYPE i.\nEXEC SQL.\n  SELECT foo INTO :foo FROM t\nENDEXEC.';
    for (const state of [stateOf(doc), stateOf(doc, abap())]) {
      const host = nameAt(state, doc.indexOf(':foo') + 2);
      assert.equal(host && declarationOf(state, host)?.from, 5);
      assert.ok(nameAt(state, doc.indexOf('SELECT foo') + 8) === null);
      const declaration = nameAt(state, 6);
      const found = declaration ? occurrences(state, declaration).map((n) => n.from) : [];
      assert.deepEqual(found, [5, doc.indexOf(':foo') + 1]);
    }
  });

  it('reads lines as SQL from the opener to the closer, but for ABAP comments', () => {
    assert.equal(
      lineComments('EXEC SQL. " c\n\n  SELECT a\n\n  " c\n\n  FROM t\n\n  ENDEXEC " c\n.'),
      '" -- -- -- " -- -- -- " "',
    );
    assert.equal(lineComments(`${amdpHeader} " c\n\n  SELECT 1;\n\n  ENDMETHOD.`), '" -- -- -- "');
    assert.equal(lineComments(`${amdpHeader}\n\n  ENDMETHOD.`), '" -- "');
    for (const doc of [
      'EXEC SQL.ENDEXEC.',
      `${amdpHeader} ENDMETHOD.`,
      'METHOD m.\n\nENDMETHOD.',
    ]) {
      assert.match(lineComments(doc), /^"[ "]*$/u, doc);
    }
  });

  it('ends an AMDP body without its closer before the statement that cannot be in it', () => {
    for (const next of ['ENDCLASS.', 'METHOD n.']) {
      const doc = `${amdpHeader}\n  SELECT 1;\n\n  ${next}`;
      assert.equal(lineComments(doc), '" -- -- "', next);
      assert.equal(lineComments(`CLASS c IMPLEMENTATION.\n${doc}`), '" " -- -- "', next);
    }
  });

  it('reads the last blank line of a body as SQL while it has no closer', () => {
    for (const doc of ['EXEC SQL.\n  SELECT a\n  ', `${amdpHeader}\n  SELECT 1;\n  `]) {
      assert.equal(lineComments(doc), '" -- --', doc);
    }
  });

  it('leaves unclosed EXEC SQL to the end of the block', () => {
    const doc = 'EXEC SQL.\n  SELECT a FROM t';
    const state = stateOf(doc);
    assert.equal(syntaxTree(state).resolveInner(doc.indexOf('FROM') + 1).name, 'Keyword');
    assert.deepEqual(state.languageDataAt('commentTokens', doc.indexOf('FROM')), [
      { line: '--', block: { open: '/*', close: '*/' } },
    ]);
  });

  it('keeps an AMDP header trailing comment as ABAP and starts SQL on the body line', () => {
    const doc = [
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT. " header note',
      '    SELECT 1 FROM dummy;',
      'ENDMETHOD.',
    ].join('\n');
    const state = stateOf(doc);
    const sqlComments = [{ line: '--', block: { open: '/*', close: '*/' } }];
    assert.deepEqual(state.languageDataAt('commentTokens', doc.indexOf('header')), [{ line: '"' }]);
    assert.deepEqual(state.languageDataAt('commentTokens', state.doc.line(2).from, 1), sqlComments);
  });
});

it('restores a SQL closer without deleting the wildcard above it', () => {
  for (const [header, closer] of [
    [amdpHeader, 'ENDMETHOD.'],
    ['EXEC SQL.', 'ENDEXEC.'],
  ] as const) {
    const doc = [header, '  SELECT', '*', '  FROM t', `*${closer}`].join('\n');
    // An unclosed EXEC SQL has no mounted SQL parser. AMDP still mounts its body.
    const sqlResult = header === amdpHeader ? doc.replace('\n*\n', '\n-- *\n') : doc;
    for (const [support, expected] of [
      [abap(), doc],
      [abapWithSql(sql({ dialect: PLSQL })), sqlResult],
    ] as const) {
      const state = stateOf(doc, support);
      const star = doc.indexOf('*');
      assert.equal(
        toggle(state, EditorSelection.single(star, doc.length)),
        doc.replace(`*${closer}`, closer),
      );
      assert.equal(toggle(state, EditorSelection.single(star), true), expected);
    }
  }
});

it('leaves a SQL block comment terminator intact without a mounted language', () => {
  const doc = [amdpHeader, '/* comment', '*/', 'ENDMETHOD.'].join('\n');
  assert.equal(toggle(stateOf(doc, abap()), EditorSelection.single(doc.indexOf('*/')), true), doc);
});

it('restores SQL delimiters without cutting leading operators or comment endings', () => {
  for (const token of ['* , col', '*/', '* FROM t', '* 2 AS total']) {
    for (const support of [abap(), abapWithSql(sql())]) {
      const doc = [amdpHeader, 'SELECT', token, '  FROM t;', '*ENDMETHOD.'].join('\n');
      const state = stateOf(doc, support);
      const start = doc.indexOf(token);
      assert.equal(
        toggle(state, EditorSelection.single(start, doc.length)),
        doc.replace('*ENDMETHOD.', 'ENDMETHOD.'),
        token,
      );
    }
  }
});

it('preserves leading SQL operators when toggling only their line in plain ABAP', () => {
  for (const [header, closer] of [
    [amdpHeader, 'ENDMETHOD.'],
    ['EXEC SQL.', 'ENDEXEC.'],
  ] as const) {
    for (const [before, expression] of [
      ['SELECT', '* FROM t;'],
      ['SELECT price', '* 2 AS total FROM t;'],
      ['SELECT price', '*factor AS total FROM t;'],
      ['SELECT price', '* ( qty + 1 ) FROM t;'],
      ['SELECT\n', '* FROM t;'],
    ] as const) {
      const doc = [header, before, expression, closer].join('\n');
      const cursor = EditorSelection.single(doc.indexOf(expression) + 1);
      assert.equal(toggle(stateOf(doc, abap()), cursor, true), doc, expression);
    }
  }
});

it('round-trips an ordinary SQL continuation without introducing an ambiguous star', () => {
  const doc = [amdpHeader, 'SELECT id', '  FROM t;', 'ENDMETHOD.'].join('\n');
  const cursor = EditorSelection.single(doc.indexOf('FROM'));
  const commented = doc.replace('  FROM', '--   FROM');
  assert.equal(toggle(stateOf(doc, abap()), cursor, true), commented);
  assert.equal(toggle(stateOf(commented, abap()), cursor, true), doc);
});

it('preserves SQL operators immediately before a starred closer', () => {
  for (const [header, closer] of [
    [amdpHeader, 'ENDMETHOD.'],
    ['EXEC SQL.', 'ENDEXEC.'],
  ] as const) {
    for (const support of [abap(), abapWithSql(sql())]) {
      for (const [head, expression] of [
        ['SELECT', '* FROM t'],
        ['SELECT price', '* 2 AS total FROM t'],
      ] as const) {
        const doc = [header, head, expression, `*${closer}`].join('\n');
        const expected = [header, head, expression, closer].join('\n');
        const start = doc.indexOf(expression);
        assert.equal(
          toggle(stateOf(doc, support), EditorSelection.single(start, doc.length)),
          expected,
        );
        const mixed = `${doc}\n*WRITE x.`;
        assert.equal(
          toggle(stateOf(mixed, support), EditorSelection.single(start, mixed.length)),
          `${expected}\nWRITE x.`,
        );
      }
    }
  }
});

it('keeps indented native SQL delimiters and ABAP comments in ABAP', () => {
  const doc = '  EXEC SQL.\n  " note\n  SELECT 1 FROM t\n  ENDEXEC.';
  for (const support of [abap(), abapWithSql(sql())]) {
    const state = stateOf(doc, support);
    assert.equal(
      toggle(state, EditorSelection.single(doc.indexOf('ENDEXEC')), true),
      doc.replace('  ENDEXEC.', '*  ENDEXEC.'),
    );
    assert.equal(
      toggle(state, EditorSelection.single(doc.indexOf('note')), true),
      doc.replace('" note', 'note'),
    );
  }
});

it('round-trips SQL leading commas and block comments across a starred closer', () => {
  for (const [header, closer] of [
    [amdpHeader, 'ENDMETHOD.'],
    ['EXEC SQL.', 'ENDEXEC.'],
  ] as const) {
    for (const body of ['SELECT a\n, b\nFROM t;', 'SELECT a\n  , b\nFROM t;', '/* c\nx\n*/']) {
      for (const [support, includeCloser] of [
        [abap(), true],
        [abap(), false],
        [abapWithSql(sql()), true],
      ] as const) {
        const doc = [header, body, closer].join('\n');
        const start = header.length + 1;
        const selection = (text: string) =>
          EditorSelection.single(start, includeCloser ? text.length : text.lastIndexOf('\n'));
        const once = toggle(stateOf(doc, support), selection(doc));
        assert.ok(once && once !== doc, doc);
        assert.equal(toggle(stateOf(once, support), selection(once)), doc);
      }
    }
  }
});

it('changes no line on a parse timeout whose quote may open a comment or an SQL name', (t) => {
  const prefix = 'WRITE x.\n'.repeat(2000);
  let time = 0;
  t.mock.method(Date, 'now', () => (time += 100));
  for (const text of ['" a\n" b', 'EXEC SQL.\nSELECT\n  "MANDT"\nINTO :lv FROM t\nENDEXEC.']) {
    for (const extensions of [abap(), abapWithSql(sql())]) {
      const doc = prefix + text;
      const state = EditorState.create({ doc, extensions });
      const pos = doc.indexOf('"') + 3;
      assert.equal(toggle(state, EditorSelection.single(pos), true), doc);
      assert.equal(syntaxTreeAvailable(state, pos), false);
    }
  }
});

it('does not inject ABAP stars into mounted SQL during a timeout', (t) => {
  const doc = `${'WRITE x.\n'.repeat(2000)}${amdpHeader}\n  SELECT 1 FROM dummy;\nENDMETHOD.`;
  let time = 0;
  t.mock.method(Date, 'now', () => (time += 100));
  const state = EditorState.create({ doc, extensions: abapWithSql(sql()) });
  const pos = doc.indexOf('SELECT');
  const result = toggle(state, EditorSelection.single(pos), true);
  assert.equal(syntaxTreeAvailable(state, pos), false);
  assert.equal(result?.slice(pos - 2), doc.slice(pos - 2));
});

it('leaves quoted identifiers intact in opaque SQL even alongside an ABAP quote comment', () => {
  const doc = [amdpHeader, 'SELECT', '"amount" FROM t;', 'ENDMETHOD.', '" note'].join('\n');
  const state = parsed(doc, [abap(), EditorState.allowMultipleSelections.of(true)]);
  const identifier = EditorSelection.cursor(doc.indexOf('amount'));
  for (const ranges of [[identifier], [identifier, EditorSelection.cursor(doc.length)]]) {
    assert.equal(toggle(state, EditorSelection.create(ranges), true), doc);
  }
});
