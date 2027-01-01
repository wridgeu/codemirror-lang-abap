import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { toggleComment } from '@codemirror/commands';
import { PLSQL, sql } from '@codemirror/lang-sql';
import { indentRange, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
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

it('leaves each statement of SQL where it is', () => {
  const doc = `${amdpHeader}\n    BEGIN;\n      x = 1;\n    END;\nENDMETHOD.`;
  assert.ok(indentRange(stateOf(doc), 0, doc.length).empty);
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

it('excludes ABAP quote comment lines from mounted AMDP SQL overlays', () => {
  for (const [comment, marker] of [
    ['  " ABAP comment', '"'],
    ['  /* abc\n  " comment */', '--'],
  ] as const) {
    const doc = `${amdpHeader}\n${comment}\n  et_out = SELECT matnr FROM mara;\nENDMETHOD.`;
    const state = stateOf(doc, abapWithSql(sql()));
    const tokens = state.languageDataAt<{ line: string }>('commentTokens', doc.indexOf('"'), 1);
    assert.equal(tokens[0]?.line, marker, comment);
    assert.equal(syntaxTree(state).resolveInner(doc.indexOf('SELECT'), 1).name, 'Keyword', comment);
  }
});

it('resolves SQL on both sides of an AMDP comment regardless of the previous lookup', () => {
  const doc = [amdpHeader, '  SELECT a', '  " note', '  FROM t;', 'ENDMETHOD " end', '.'].join(
    '\n',
  );
  const state = stateOf(doc, abapWithSql(sql()));
  const tree = syntaxTree(state);
  for (const word of ['FROM', 'SELECT']) {
    // Prime the lookup cache in the gap between the two SQL ranges.
    const pos = doc.indexOf(word);
    assert.equal(tree.resolveInner(doc.indexOf('note'), 1).name, 'SqlScript');
    assert.equal(tree.resolveInner(pos, 1).name, 'Keyword', word);
    assert.equal(tree.resolveInner(doc.indexOf('note'), -1).name, 'SqlScript');
    assert.equal(tree.resolveInner(pos + word.length, -1).name, 'Keyword', word);
  }
  assert.deepEqual(words(state, amdpHeader.length, doc.indexOf('ENDMETHOD')), [
    'SELECT:tok-keyword',
    'FROM:tok-keyword',
  ]);
});
