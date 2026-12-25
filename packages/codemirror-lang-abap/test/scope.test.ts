import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';

import { chainEnd, chainOf, chainStart, isChainOperand, isTableIndex } from '../src/chains.ts';
import { abapCompletion } from '../src/complete.ts';
import { declarationHover } from '../src/hover.ts';
import { declarationOf, nameAt, occurrences } from '../src/references.ts';
import { parsed } from './parsed.ts';

const doc = [
  'REPORT zdemo.', // 0
  'DATA gv_count TYPE i.', // 1
  'DATA lv_x TYPE string.', // 2
  'CLASS lcl DEFINITION.', // 3
  '  PUBLIC SECTION.', // 4
  '    METHODS run IMPORTING iv_n TYPE i.', // 5
  'ENDCLASS.', // 6
  'CLASS lcl IMPLEMENTATION.', // 7
  '  METHOD run.', // 8
  '    DATA lv_x TYPE i.', // 9
  "    lv_x = gv_count + iv_n. \" lv_x in a comment, 'lv_x' below", // 10
  "    WRITE: 'lv_x', LV_X.", // 11
  '  ENDMETHOD.', // 12
  'ENDCLASS.', // 13
  'FORM show USING p TYPE i.', // 14
  '  WRITE: lv_x, p, gv_count.', // 15
  '  DATA(lv_y) = NEW lcl( ).', // 16
  '  lv_y->run( iv_n = p ).', // 17
  'ENDFORM.', // 18
  'START-OF-SELECTION.', // 19
  '  lv_x = `a`.', // 20
  '  PERFORM show USING gv_count.', // 21
].join('\n');

const state = parsed(doc);
const lines = doc.split('\n');

/** The position of the `nth` match of `word` on line `line` (0-based). */
function at(line: number, word: string, nth = 0): number {
  const text = lines[line] ?? '';
  let col = -1;
  for (let i = 0; i <= nth; i++) col = text.indexOf(word, col + 1);
  assert.ok(col >= 0, `${word} on line ${line}`);
  return state.doc.line(line + 1).from + col;
}

/** The occurrences of the name at `pos`, as `line:column` strings (0-based lines). */
function marks(pos: number): string[] {
  const node = nameAt(state, pos);
  if (!node) return [];
  return occurrences(state, node).map((n) => {
    const line = state.doc.lineAt(n.from);
    return `${line.number - 1}:${n.from - line.from}`;
  });
}

/** The line of the declaration of the name at `pos`, trimmed, or null. */
function declared(pos: number): string | null {
  const node = nameAt(state, pos);
  const decl = node && declarationOf(state, node);
  return decl && state.doc.lineAt(decl.from).text.trim();
}

describe('occurrences', () => {
  it('finds a local name in its procedure only, ignoring case, comments and literals', () => {
    assert.deepEqual(marks(at(10, 'lv_x')), ['9:9', '10:4', '11:19']);
  });

  it('finds a global name everywhere except in procedures that declare their own', () => {
    assert.deepEqual(marks(at(20, 'lv_x')), ['2:5', '15:9', '20:2']);
    assert.deepEqual(marks(at(1, 'gv_count')), ['1:5', '10:11', '15:18', '21:21']);
  });

  it('works on both sides of the cursor and not on keywords', () => {
    assert.deepEqual(marks(at(20, 'lv_x') + 4), marks(at(20, 'lv_x')));
    assert.deepEqual(marks(at(20, 'lv_x') - 1), []);
    assert.deepEqual(marks(at(1, 'TYPE') + 1), []);
    assert.deepEqual(marks(at(10, "'lv_x'") + 1), []);
  });

  it('finds only what lies in the given ranges, a name the ranges both touch once', () => {
    const node = nameAt(state, at(1, 'gv_count'))!;
    const all = occurrences(state, node).map((n) => n.from);
    const first = all[1]!;
    const last = all[3]!;
    const ranges = [
      { from: 0, to: first + 2 },
      { from: first + 2, to: state.doc.line(21).from },
      { from: last, to: last + 3 },
    ];
    assert.deepEqual(
      occurrences(state, node, ranges).map((n) => n.from),
      [all[0], first, all[2], last],
    );
    assert.deepEqual(occurrences(state, node, [{ from: first + 1, to: first + 1 }]), []);
  });
});

describe('escaped names', () => {
  it('reads !iv_a as iv_a: its declaration, occurrences and completion', () => {
    const text = [
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS m IMPORTING !iv_a TYPE i.',
      'ENDCLASS.',
      'CLASS c IMPLEMENTATION.',
      '  METHOD m.',
      '    DATA(x) = iv_a.',
      '    x = !iv_a.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const s = parsed(text);
    const use = text.indexOf('= iv_a') + 2;
    const node = nameAt(s, use);
    assert.equal(node && s.doc.sliceString(node.from, node.to), 'iv_a');
    const decl = node && declarationOf(s, node);
    assert.equal(decl?.from, text.indexOf('!iv_a') + 1);
    assert.deepEqual(
      occurrences(s, node!).map((n) => n.from),
      [text.indexOf('!iv_a') + 1, use, text.lastIndexOf('!iv_a') + 1],
    );
    const result = abapCompletion(new CompletionContext(s, use + 2, true)) as {
      options: { label: string }[];
    } | null;
    const labels = result?.options.map((o) => o.label) ?? [];
    assert.ok(labels.includes('iv_a') && !labels.includes('!iv_a'), labels.join(' '));
  });
});

describe('declarationOf', () => {
  it('finds local and global variables, parameters, methods, forms and classes', () => {
    assert.equal(declared(at(10, 'lv_x')), 'DATA lv_x TYPE i.');
    assert.equal(declared(at(20, 'lv_x')), 'DATA lv_x TYPE string.');
    assert.equal(declared(at(10, 'gv_count')), 'DATA gv_count TYPE i.');
    assert.equal(declared(at(15, 'p')), 'FORM show USING p TYPE i.');
    assert.equal(declared(at(17, 'lv_y')), 'DATA(lv_y) = NEW lcl( ).');
    assert.equal(declared(at(17, 'run')), 'METHODS run IMPORTING iv_n TYPE i.');
    assert.equal(declared(at(21, 'show')), 'FORM show USING p TYPE i.');
    assert.equal(declared(at(16, 'lcl')), 'CLASS lcl DEFINITION.');
  });

  it('finds chained methods, untyped data, attributes and global field symbols', () => {
    const text = [
      'CLASS c DEFINITION.', // 0
      '  PUBLIC SECTION.', // 1
      '    METHODS: a, b.', // 2
      '    DATA mv TYPE i.', // 3
      'ENDCLASS.', // 4
      'FIELD-SYMBOLS <gs> TYPE any.', // 5
      'DATA x.', // 6
      'CLASS c IMPLEMENTATION.', // 7
      '  METHOD a.', // 8
      '    me->b( ). mv = x.', // 9
      '    ASSIGN mv TO <gs>.', // 10
      '  ENDMETHOD.', // 11
      'ENDCLASS.', // 12
    ].join('\n');
    const st = parsed(text);
    const decl = (line: number, word: string) => {
      const pos = st.doc.line(line + 1).from + (text.split('\n')[line] ?? '').indexOf(word);
      const node = nameAt(st, pos);
      const found = node && declarationOf(st, node);
      return found && st.doc.lineAt(found.from).text.trim();
    };
    assert.equal(decl(9, 'b('), 'METHODS: a, b.');
    assert.equal(decl(9, 'mv'), 'DATA mv TYPE i.');
    assert.equal(decl(9, 'x.'), 'DATA x.');
    assert.equal(decl(10, '<gs>'), 'FIELD-SYMBOLS <gs> TYPE any.');
  });

  it('finds nothing for names the document does not declare', () => {
    assert.equal(declared(at(0, 'zdemo')), null);
  });
});

describe('abapHover', () => {
  it('shows the declaration line of the name under the pointer', () => {
    assert.deepEqual(declarationHover(state, at(17, 'run') + 1), {
      from: at(17, 'run'),
      to: at(17, 'run') + 3,
      line: 6,
      text: 'METHODS run IMPORTING iv_n TYPE i.',
    });
  });

  it('shows nothing on a declaration, a keyword or an undeclared name', () => {
    assert.equal(declarationHover(state, at(9, 'lv_x')), null);
    assert.equal(declarationHover(state, at(9, 'DATA') + 1), null);
    assert.equal(declarationHover(state, at(0, 'zdemo')), null);
  });
});

// Classes large enough to be trees of their own, which an incremental parse keeps.
const block = (name: string) =>
  [
    `CLASS ${name} DEFINITION.`,
    '  PUBLIC SECTION.',
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `    DATA mv_${name}_${i} TYPE i.`),
    `    METHODS run_${name} IMPORTING iv_${name} TYPE i.`,
    'ENDCLASS.',
    `CLASS ${name} IMPLEMENTATION.`,
    `  METHOD run_${name}.`,
    `    DATA lv_${name} TYPE i.`,
    ...[1, 2, 3, 4, 5, 6].map((i) => `    lv_${name} = iv_${name} + gv_top + mv_${name}_${i}.`),
    '  ENDMETHOD.',
    'ENDCLASS.',
  ].join('\n');

/** All a state says of its names: declarations, occurrences and completions. */
function answers(s: EditorState) {
  const names: string[] = [];
  syntaxTree(s).iterate({
    enter(ref) {
      const node = nameAt(s, ref.from);
      if (!node || node.from !== ref.from || ref.name !== node.name) return;
      const decl = declarationOf(s, node);
      const occ = occurrences(s, node).map((n) => n.from);
      names.push(`${node.from} ${node.name} -> ${decl?.from} ${decl?.name} [${occ.join()}]`);
    },
  });
  const labels = (pos: number) =>
    (abapCompletion(new CompletionContext(s, pos, true)) as CompletionResult | null)?.options.map(
      (o) => o.label,
    );
  assert.ok(names.length > 0, 'expected references to compare');
  const method = s.doc.toString().indexOf('lv_three = ') + 3;
  return { names, inMethod: labels(method), members: labels(s.doc.length) };
}

describe('scopes after an edit', () => {
  const text = [
    'REPORT zdemo.',
    'DATA gv_top TYPE i.',
    ...['one', 'two', 'three'].map(block),
    'START-OF-SELECTION.',
    '  DATA(lo) = NEW two( ).',
    '  gv_top = lo->mv_two_1.',
    '  lo->',
  ].join('\n');

  const before = parsed(text);
  const reused = (after: EditorState) => {
    const trees = new Set(
      syntaxTree(before)
        .topNode.getChildren('ClassBlock')
        .map((n) => n.tree),
    );
    return syntaxTree(after)
      .topNode.getChildren('ClassBlock')
      .some((n) => n.tree !== null && trees.has(n.tree));
  };
  const edits: [string, (t: string) => { from: number; to?: number; insert?: string }][] = [
    ['inserts a line before every block', () => ({ from: 14, insert: '* moved\n' })],
    [
      'declares a member in one class',
      (t) => ({ from: t.indexOf('    METHODS run_two'), insert: '    DATA mv_new TYPE i.\n' }),
    ],
    [
      'removes a global declaration',
      (t) => ({ from: t.indexOf('DATA gv_top'), to: t.indexOf('CLASS one') }),
    ],
    [
      'renames a local name inside a method',
      (t) => ({ from: t.indexOf('lv_three'), to: t.indexOf('lv_three') + 8, insert: 'lv_3' }),
    ],
  ];
  for (const [what, edit] of edits) {
    it(`answers as a fresh parse after an edit that ${what}`, () => {
      answers(before); // fill the caches of the trees the edit keeps
      const changed = before.update({ changes: edit(text) }).state;
      assert.ok(ensureSyntaxTree(changed, changed.doc.length, 5000));
      const after = changed.update({}).state;
      assert.ok(reused(after), 'the edit keeps the tree of a class');
      const actual = answers(after);
      assert.ok(actual.inMethod?.includes('iv_three'));
      assert.ok(actual.members);
      assert.ok(actual.members.includes('mv_two_1'));
      const edited = after.doc.toString();
      assert.equal(actual.members.includes('mv_new'), edited.includes('DATA mv_new TYPE'));
      for (const name of ['gv_top', 'lv_three']) {
        const use = nameAt(after, edited.lastIndexOf(name));
        assert.ok(use);
        const declaration = edited.indexOf(`DATA ${name} TYPE`);
        assert.equal(
          declarationOf(after, use)?.from,
          declaration < 0 ? undefined : declaration + 'DATA '.length,
        );
      }
      assert.deepEqual(actual, answers(parsed(edited)));
    });
  }
});

/** The labels completion offers at `pos` (explicitly). */
const labels = (s: EditorState, pos: number) =>
  new Set(
    (abapCompletion(new CompletionContext(s, pos, true)) as CompletionResult | null)?.options.map(
      (o) => o.label,
    ),
  );

it('types a parameter by the method that declares it', () => {
  const text = [
    'CLASS lcl_a DEFINITION. PUBLIC SECTION. METHODS in_a. ENDCLASS.',
    'CLASS lcl_b DEFINITION. PUBLIC SECTION. METHODS in_b. ENDCLASS.',
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS first IMPORTING iv_n TYPE REF TO lcl_a.',
    '    METHODS second IMPORTING iv_n TYPE REF TO lcl_b.',
    '    DATA iv_n TYPE REF TO lcl.',
    'ENDCLASS.',
    'CLASS lcl IMPLEMENTATION.',
    '  METHOD first.',
    '    iv_n->',
    '  ENDMETHOD.',
    '  METHOD second.',
    '    iv_n->',
    '  ENDMETHOD.',
    'ENDCLASS.',
  ].join('\n');
  const methods = parsed(text);
  const first = text.indexOf('iv_n->') + 6;
  const second = text.lastIndexOf('iv_n->') + 6;
  assert.deepEqual(labels(methods, first), new Set(['in_a']));
  assert.deepEqual(labels(methods, second), new Set(['in_b']));
  const node = nameAt(methods, second - 3);
  const declaration = node && declarationOf(methods, node);
  assert.equal(declaration?.from, text.indexOf('iv_n TYPE REF TO lcl_b'));
});

it('separates table indexes from whole tables, unfinished indexes and calls', () => {
  for (const [suffix, expected] of [
    ['[ 1 ].', true],
    ['[ id = key ].', true],
    ['[].', false],
    ['[ ].', false],
    ['[ 1', false],
    ['( 1 ).', false],
  ] as const) {
    const source = `x = rows${suffix}`;
    const operand = syntaxTree(parsed(source)).resolve(source.indexOf('rows'), 1);
    assert.ok(operand.nextSibling);
    assert.equal(isTableIndex(operand.nextSibling), expected, suffix);
  }
});

it('bounds selector paths at whitespace and normalizes calls and table keys', () => {
  for (const [expr, expected] of [
    ['rows[ id = key ]-amount', 'rows[ ]-amount'],
    ['rows[]-amount', 'rows'],
    ['rows[ 1 ] + amount', 'rows'],
    ['rows [ 1 ]-amount', 'rows'],
    ['obj->get( key )->amount', 'obj->get( )->amount'],
    ['obj->get( key ) + amount', 'obj->get'],
    ['obj->get( key ) ->amount', 'obj->get'],
  ] as const) {
    const source = `x = ${expr}.`;
    const current = parsed(source);
    const start = source.indexOf(expr);
    const first = syntaxTree(current).resolve(start, 1);
    const end = chainEnd(first);
    assert.equal(chainOf(first, end, current.doc), expected, expr);
    assert.equal(chainStart(end).from, start, expr);
  }
});

it('accepts a host field symbol as a selector root but excludes expressions and selectors', () => {
  for (const [expr, expected] of [
    ['@<row>-id', true],
    ['@( x )', false],
  ] as const) {
    const query = `SELECT SINGLE id FROM t WHERE id = ${expr} INTO @result.`;
    const header = syntaxTree(parsed(query)).resolve(query.indexOf('@'), 1).parent;
    assert.equal(header?.name, 'HostExpression');
    assert.equal(isChainOperand(header), expected);
    if (expected) assert.equal(isChainOperand(header.nextSibling), false);
  }
});
