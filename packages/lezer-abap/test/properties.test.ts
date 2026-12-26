import assert from 'node:assert/strict';
import { it } from 'node:test';

import { TreeFragment } from '@lezer/common';
import * as fc from 'fast-check';

import { parser } from '../src/index.ts';
import * as words from '../src/words.ts';
import { abapSource, editOf, PIECES } from './arbitraries.ts';
import { shape } from './shape.ts';
import { treeFiles } from './tree-tests.ts';

const anyText = fc.oneof(abapSource(), fc.string({ maxLength: 200, unit: 'binary' }));

it('parses any input into a tree that covers it exactly', () => {
  fc.assert(
    fc.property(anyText, (src) => {
      const tree = parser.parse(src);
      assert.equal(tree.type.name, 'Program');
      assert.equal(tree.length, src.length);
      // Every node has a type and lies inside its parent.
      tree.iterate({
        enter(node) {
          const parent = node.node.parent;
          assert.ok(node.name.length > 0);
          assert.ok(
            (parent?.from ?? 0) <= node.from &&
              node.from <= node.to &&
              node.to <= (parent?.to ?? src.length),
          );
        },
      });
    }),
    { numRuns: 500 },
  );
});

/**
 * Checks that no error node stands before the end of the text. Lezer's error recovery may drop
 * words, or end blocks that go on, so that later code reads otherwise: every token has to fit
 * where it stands.
 */
const checkFits = (src: string) =>
  parser.parse(src).iterate({
    enter: ({ type, from }) => assert.ok(!type.isError || from === src.length, src),
  });

it('leaves no error node before the end of the text', () => {
  // All of the shortest texts, so that finding a fault in one does not depend on luck.
  for (const word of Object.values(words).flat()) checkFits(word);
  for (const first of PIECES) for (const second of PIECES) checkFits(`${first} ${second}`);
  fc.assert(fc.property(anyText, checkFits), { numRuns: 500 });
});

it('skips each character that starts no token', () => {
  const chars = Array.from({ length: 0x180 }, (_, code) => String.fromCharCode(code));
  const strays = new Set(chars.filter((c) => /[^\t\n\r -~]|[{;\\]/u.test(c)));
  for (const char of strays) {
    const tree = parser.parse(`x ${char} = 1.`).toString();
    const statement = 'Statement(Identifier,Invalid,Operator,Number,".")';
    assert.equal(tree, `Program(${statement})`, JSON.stringify(char));
  }
  // Any other one ends a run of them.
  for (const char of chars.filter((c) => !strays.has(c))) {
    assert.equal(parser.parse(`x {${char}`).resolve(2, 1).to, 3, JSON.stringify(char));
  }
});

it('reparses an edit incrementally into the same tree as a fresh parse', () => {
  // The tokenizer looks behind the token start, which Lezer does not track for node reuse.
  const docAndEdits = abapSource().chain((doc) =>
    fc.tuple(fc.constant(doc), fc.array(editOf(doc), { minLength: 1, maxLength: 5 })),
  );
  fc.assert(
    fc.property(docAndEdits, ([doc, edits]) => {
      let fragments = TreeFragment.addTree(parser.parse(doc));
      for (const { from, to, insert } of edits) {
        const at = Math.min(from, doc.length);
        const end = Math.min(to, doc.length);
        doc = doc.slice(0, at) + insert + doc.slice(end);
        const change = { fromA: at, toA: end, fromB: at, toB: at + insert.length };
        fragments = TreeFragment.applyChanges(fragments, [change]);
        const tree = parser.parse(doc, fragments);
        assert.equal(shape(tree), shape(parser.parse(doc)));
        fragments = TreeFragment.addTree(tree, fragments);
      }
    }),
    { numRuns: 300 },
  );
});

it('ignores letter case', () => {
  fc.assert(
    fc.property(abapSource(), (src) => {
      assert.equal(
        parser.parse(src.toUpperCase()).toString(),
        parser.parse(src.toLowerCase()).toString(),
      );
    }),
    { numRuns: 300 },
  );
});

/** `text` cut before each token behind a blank, except in native SQL and the text of templates. */
function piecesOf(text: string) {
  const starts = new Set([0]);
  parser.parse(text).iterate({
    enter({ name, from, node }) {
      const inTemplate = name === 'TemplateEscape' || name === 'InterpolationStart';
      if (!node.firstChild && !inTemplate && /\s/u.test(text.charAt(from - 1))) starts.add(from);
      return name !== 'ExecSqlBlock';
    },
  });
  const cuts = [...starts, text.length];
  return cuts.slice(1).map((to, i) => text.slice(cuts[i], to));
}

/** The nodes of `text` without its comments and pragmas. */
const nodesOf = (text: string) =>
  String(parser.parse(text)).replaceAll(/(?:LineComment|Pragma),|,(?:LineComment|Pragma)/gu, '');

it('reads the words around a pragma or a comment of any length as those around a line break', () => {
  const comment = `" ${'c'.repeat(300)} = 1\n`;
  for (const { name, text } of treeFiles.flatMap(({ tests }) => tests)) {
    // In the SQLScript of METHOD ... BY DATABASE `"` starts a quoted name.
    if (/database/iu.test(text)) continue;
    const pieces = piecesOf(text);
    for (const between of [comment, '##NEEDED\n'])
      assert.equal(nodesOf(pieces.join(between)), nodesOf(pieces.join('\n')), name);
  }
});

/** The blocks and branches of `text`: where each starts, and where the ones with a closer end. */
function blocksOf(text: string) {
  const blocks: string[] = [];
  parser.parse(text).iterate({
    enter({ name, from, to }) {
      if (/(?:Block|Branch)$/u.test(name) && name !== 'StructBlock') {
        blocks.push(/Branch|Event/u.test(name) ? `${name} ${from}` : `${name} ${from} ${to}`);
      }
    },
  });
  return blocks;
}

const HALF_TYPED =
  `x|x =|x = a +|x = a &&|x = 'a|x = lt[|x = lt[ a = 1|x = f(|x = f( a,|x = f( a = |x->|
x = VALUE #(|CLEAR|CLEAR:|CLEAR: a,|MOVE a TO|CHECK a = 1 AND|CHECK NOT|CHECK a IS|WRITE /|DATA|
WRITE AT 10 a|DATA a TYPE|DATA: a TYPE i,|CALL METHOD|CALL FUNCTION 'F' EXPORTING a =|PERFORM|
PERFORM f USING|SELECT SINGLE * FROM t WHERE a =|READ TABLE lt WITH KEY|SORT lt BY|SPLIT a AT|
RAISE EXCEPTION TYPE|DELETE lt WHERE|SET|GET|RETURN|(|-`.split(/\|\n?/u);
const BLOCKS_BELOW = [
  '',
  'IF a = 1.\nELSEIF b = 1.\nELSE.\nENDIF.\n',
  'CASE a.\n  WHEN 1.\nENDCASE.\n',
  'LOOP AT lt INTO ls.\nENDLOOP.\n',
  'DO.\nENDDO.\n',
  'WHILE a = 1.\nENDWHILE.\n',
  'TRY.\nCATCH cx.\nENDTRY.\n',
  'EXEC SQL.\nENDEXEC.\n',
  'DEFINE m.\nEND-OF-DEFINITION.\n',
];
const BLOCKS_AROUND = [
  ['', ''],
  ['IF a = 1.', 'ELSE.\nENDIF.'],
  ['IF a = 1.', 'ELSEIF b = 1.\nENDIF.'],
  ['CASE a.\n  WHEN 1.', '  WHEN 2.\nENDCASE.'],
  ['LOOP AT lt INTO ls.', 'ENDLOOP.'],
  ['TRY.', 'CATCH cx.\nCLEANUP.\nENDTRY.'],
  ['SELECT * FROM t INTO ls.', 'ENDSELECT.'],
  ['CLASS c IMPLEMENTATION.\nMETHOD m.', 'ENDMETHOD.\nMETHOD n.\nENDMETHOD.\nENDCLASS.'],
  ['START-OF-SELECTION.', 'END-OF-SELECTION.'],
] as const;

/** Whether `next` goes on `statement`: CASE and WHEN on ABAP SQL, WHEN and WHILE on `VALUE #(`. */
const goesOn = (statement: string, next: string) =>
  (/^(?:SELECT|DELETE)/u.test(statement) && /^\s*(?:CASE|WHEN)/u.test(next)) ||
  (statement.endsWith('#(') && /^\s*WH(?:EN|ILE)/u.test(next));

it('reads the blocks around and below a half-typed statement as without it', () => {
  for (const [before, after] of BLOCKS_AROUND) {
    for (const next of BLOCKS_BELOW.map((below) => below + after)) {
      for (const statement of HALF_TYPED.filter((text) => !goesOn(text, next))) {
        const [typed, blank] = [statement, ' '.repeat(statement.length)].map((line) =>
          blocksOf(`${before}\n${line}\n${next}`),
        );
        assert.deepEqual(typed, blank, `${statement}\n${next}`);
      }
    }
  }
});

it('parses the same when the input parses another text while it is read', () => {
  // No state of a parse may live in a module: a nested parse would change it.
  const text = 'IF a. ENDIF. DATA(x) = VALUE #( ). x = ls-comp.';
  const input = {
    length: text.length,
    lineChunks: false,
    chunk(from: number) {
      parser.parse('LOOP AT t INTO DATA(s). ENDLOOP.');
      return text.slice(from, from + 1);
    },
    read: (from: number, to: number) => text.slice(from, to),
  };
  assert.equal(parser.parse(input).toString(), parser.parse(text).toString());
});

/**
 * Milliseconds to parse `src`: the median of five runs, which one slow run (a collection, another
 * process) does not move.
 */
function parseTime(src: string): number {
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    assert.equal(parser.parse(src).length, src.length);
    return performance.now() - start;
  });
  return times.toSorted((a, b) => a - b)[2] ?? 0;
}

/** Ordinary code of at least `length` characters, the baseline for parse time. */
const ordinary = (length: number): string =>
  'METHOD m.\n  IF a = 1.\n    x = lo->m( b ).\n  ENDIF.\nENDMETHOD.\n'.repeat(length / 60 + 1);

it('parses pathological input in time comparable to ordinary code', () => {
  // Relative to ordinary code of the same length, so slow machines pass too. Work that grows with
  // the text alone stays below 4x; reading on or back over the statement for each word measured 40x
  // and more on the last inputs. The SELECT look-ahead needs no input here: it runs only at a
  // statement start and stops at its period, so it stays linear. Both times are medians, so a
  // single slow run neither fails the test nor hides a regression. Stryker, whose code defines the
  // global `__stryker__`, slows down the tokenizer but not @lezer/lr, hence its own limit.
  const limit = '__stryker__' in globalThis ? 200 : 20;
  const inputs = [
    `SELECT a,\n${'  CASE WHEN a = 1 THEN 1\n  ELSE 2 END,\n'.repeat(2000)} FROM t INTO TABLE @r.`,
    `x = ${Array.from({ length: 20000 }, () => 'a').join(' + ')}.`,
    `x = ${'( '.repeat(5000)}1${' )'.repeat(5000)}.`,
    'IF a = 1.\n'.repeat(2000),
    // Methods without their period or ENDMETHOD: Lezer's error recovery for each measured 30x.
    'METHOD m\n'.repeat(2000),
    // Keyword pairs limited to some statements on one line: each read its statement's first word.
    'TYPES t TYPE TABLE OF line WITH EMPTY KEY '.repeat(2000),
    `|${'a{ '.repeat(5000)}`,
    // Text that is no ABAP: Lezer's error recovery tried dozens of parses for each such token
    // (measured 50x for the closing brackets, 15x for the unclosed ones).
    ') '.repeat(10_000),
    String.raw`] } ; { \ § `.repeat(2000),
    'x = f( g[ |{ a.\n'.repeat(1500),
    '##a[. '.repeat(4000),
    // Tokens that read by ones far before or behind them in one statement: a closing bracket by
    // the open ones, IN by the expression before it, a word by the run of words after it.
    '}('.repeat(40_000),
    'f( a IN b )'.repeat(40_000),
    `IF ${'a IN '.repeat(40_000)}`,
    'any/1'.repeat(12_000),
  ];
  for (const src of inputs) {
    const code = ordinary(src.length);
    const baseline = Math.max(parseTime(code), 5);
    const ratio = parseTime(src) / baseline;
    assert.ok(ratio < limit, `${ratio.toFixed(0)}x for ${JSON.stringify(src.slice(0, 30))}`);
  }
});

it('matches fresh parse after removing and restoring /* inside an EXEC SQL block', () => {
  const pad = 'abc '.repeat(500);
  const old = `EXEC SQL.\n/*\nx.\n${pad}ENDEXEC.\n${pad}\n*/\nENDEXEC.\n${'WRITE x.\n'.repeat(100)}`;
  const openAt = old.indexOf('/*');
  const next = `${old.slice(0, openAt)}  ${old.slice(openAt + 2)}`;
  const fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(old)), [
    { fromA: openAt, toA: openAt + 2, fromB: openAt, toB: openAt + 2 },
  ]);
  assert.equal(shape(parser.parse(next, fragments)), shape(parser.parse(next)));
  const reinserted = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(next)), [
    { fromA: openAt, toA: openAt + 2, fromB: openAt, toB: openAt + 2 },
  ]);
  assert.equal(shape(parser.parse(old, reinserted)), shape(parser.parse(old)));
});
