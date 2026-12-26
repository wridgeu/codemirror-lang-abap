import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Input, Tree, TreeBuffer, TreeCursor, TreeFragment } from '@lezer/common';
import { LRParser } from '@lezer/lr';

import { parser } from '../src/index.ts';
import { edited, lineInput, shape } from './shape.ts';

type Node = Tree | TreeBuffer;

/** Every tree and buffer in `tree`. */
function nodesOf(tree: Tree, out = new Set<Node>()) {
  out.add(tree);
  for (const child of tree.children) {
    if (child instanceof Tree) nodesOf(child, out);
    else out.add(child);
  }
  return out;
}

/** Ranges of the nodes of `tree` that come from `old`, outermost only. */
function reusedRanges(tree: Tree, old: Set<Node>, pos = 0, out: [number, number][] = []) {
  for (const [i, child] of tree.children.entries()) {
    const start = pos + tree.positions[i]!;
    if (old.has(child)) out.push([start, start + child.length]);
    else if (child instanceof Tree) reusedRanges(child, old, start, out);
  }
  return out;
}

const method = (i: number) =>
  `  METHOD m${i}.\n    IF a = ${i}.\n      x = y + ${i}.\n    ENDIF.\n  ENDMETHOD.\n`;

/** Tiny buffers make small nodes trees, which Lezer can reuse. */
const TINY = parser.configure({ bufferLength: 8 });
/** Code that keeps a node clear of a change. */
const FAR = 'x = 1. y = 2. z = 3. x = 4. y = 5.\n';

/** Reparses `text` after inserting `insert` at `at`; the reused node starts and the trees. */
function reparse(
  text: string,
  at: number,
  insert: string,
  { input = (t: string): Input | string => t, p = parser } = {},
) {
  const old = p.parse(input(text));
  const next = text.slice(0, at) + insert + text.slice(at);
  const change = { fromA: at, toA: at, fromB: at, toB: at + insert.length };
  const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old), [change]);
  const tree = p.parse(input(next), fragments);
  assert.equal(shape(tree), shape(p.parse(next)));
  const ranges = reusedRanges(tree, nodesOf(old));
  return { starts: ranges.map(([from]) => from), ranges, tree };
}

describe('incremental reuse', () => {
  const methods = Array.from({ length: 80 }, (_, i) => method(i));
  const doc = `CLASS c IMPLEMENTATION.\n${methods.join('')}ENDCLASS.\n`;

  for (const [name, input] of [
    ['a string', (t: string) => t],
    ['line chunks', lineInput],
  ] as const) {
    it(`reuses nodes before and after a change (${name})`, () => {
      const at = doc.indexOf('x = y + 40');
      const { starts } = reparse(doc, at, ' ', { input });
      assert.ok(
        starts.some((s) => s < at - 1000),
        'before',
      );
      assert.ok(
        starts.some((s) => s > at + 1000),
        'after',
      );
      assert.ok(
        starts.every((s) => s < at - 40 || s > at),
        'none at the change',
      );
    });
  }

  it('reuses nodes around a block without its END', () => {
    const text = doc.replace(
      '    ENDIF.\n  ENDMETHOD.\n  METHOD m25.',
      '  ENDMETHOD.\n  METHOD m25.',
    );
    const at = text.indexOf('x = y + 55');
    const unclosed = text.indexOf('METHOD m24');
    const { starts } = reparse(text, at, ' ');
    assert.ok(starts.some((s) => s < unclosed - 500));
    assert.ok(starts.some((s) => s > unclosed && s < at - 500));
    assert.ok(starts.some((s) => s > at + 100));
  });

  it('reuses a block as a whole, with its END or without', () => {
    // It is the only statement of its method: no nameless node around it is reused instead.
    const before = `METHOD m.\n* ${'c'.repeat(60)}\n`;
    for (const end of ['', '\nENDIF.']) {
      const block = `IF a = b.\n${FAR.trimEnd()}${end}`;
      const text = `${before}${block}\nENDMETHOD.\n`;
      const { ranges } = reparse(text, before.indexOf('.'), 'x', { p: TINY });
      const start = before.length + 1;
      assert.deepEqual(ranges, [[start, start + block.length]], JSON.stringify(end));
    }
  });

  it('restarts reuse right behind the statement after the change', () => {
    const at = doc.indexOf('x = y + 40');
    const { starts } = reparse(doc, at, ' ', { p: TINY });
    const next = doc.indexOf('ENDIF.', at) + 'ENDIF.'.length;
    assert.ok(
      starts.some((s) => s > at && s <= next + 60),
      'close behind',
    );
  });

  it('reuses the statements behind a bracket the change leaves open', () => {
    // The period of the statement ends the bracket: the rest of the document is as it was.
    const at = doc.indexOf('y + 40');
    for (const insert of ['f( ', 'lt[ ', '|{ ', 'VALUE #( ( ']) {
      const { starts } = reparse(doc, at, insert, { p: TINY });
      const next = doc.indexOf('ENDIF.', at) + 'ENDIF.'.length;
      assert.ok(
        starts.some((s) => s > at && s <= next + 60),
        `close behind ${insert}`,
      );
    }
  });

  it('stops reuse before the code ahead of a change, even across comment lines', () => {
    const commented = doc.replace('  METHOD m40.', `* ${'c'.repeat(60)}\n  METHOD m40.`);
    const at = commented.indexOf('METHOD m40') + 2;
    const { ranges } = reparse(commented, at, 'x', { p: TINY });
    const codeEnd = commented.lastIndexOf('ENDMETHOD.', at) + 'ENDMETHOD.'.length;
    // The method before ends the code ahead of the change: METHOD m40 decided where it ends.
    assert.ok(ranges.some(([from, to]) => to < codeEnd && from < at));
    assert.ok(ranges.every(([from, to]) => to < codeEnd || from > at));
  });

  it('reads a word after a reused node by the class of its last token', () => {
    // Found by fuzzing: the node Lezer reused ends with `-`, whose class depends on the token
    // before it; read as a keyword, `-METHODS` became a statement word.
    const before = [
      '    CLASS      IMPORTING',
      '        !iv_text     -METHODS add_tag_prefix',
      '      IMPORTING',
      '        !iv_text       TYPE csequence',
      "      RETURNING'",
      '        VALUE(rv_text) TYPE string.',
      '   IMPORTING',
      '        !iv_textUE(rv_text) TYPE string.',
      '',
      '      rv_text = zif_abapgit_git_definitions=>c_git_branch-tags_prefix && iv_text.',
      "    REPLACE zif_abapgit_git_definitions=>c_git_branch-peel IN rv_text WITH ''.",
      '  ENDMETHOD.',
      '',
      '  METHOD remove_tag_prefix.',
      '',
      '    rv_text = iv_text.',
      '',
      '*    REPLtext.',
      '',
      '*    REPLAACE FIRST OCCURRENCE OF zif_abapgit_git_definitions=>c_git_branch-tags_prefix',
      '      ',
    ].join('\n');
    const from = before.indexOf('   IMPORTING\n        !iv_textUE');
    const to = before.indexOf('    rv_text = zif');
    const next = before.slice(0, from) + before.slice(to);
    const p = parser.configure({ bufferLength: 128 });
    const change = { fromA: from, toA: to, fromB: from, toB: from };
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(p.parse(before)), [change]);
    assert.equal(shape(p.parse(next, fragments)), shape(p.parse(next)));
  });

  it('restarts reuse after a `}` line as a fresh parse reads it', () => {
    // Found by fuzzing: the first word of the statement, which the edit changes, tells how INITIAL
    // reads far behind it.
    for (const b of [8, 128, 1024]) {
      const p = parser.configure({ bufferLength: b });
      for (const before of [
        `APPEND\n}.${' '.repeat(18)}APPEND INITIAL LINE`,
        `APPEND\n}.${' '.repeat(18)}APPEND INITIAL LINE TO ${'a'.repeat(b)}\n.${' '.repeat(3 * b)}`,
      ]) {
        const next = `X${before.slice(1)}`;
        const change = { fromA: 0, toA: 1, fromB: 0, toB: 1 };
        const fragments = TreeFragment.applyChanges(TreeFragment.addTree(p.parse(before)), [
          change,
        ]);
        assert.equal(shape(p.parse(next, fragments)), shape(p.parse(next)), `buffer ${b}`);
      }
    }
  });

  it('reuses no statement that ends in a zero-length error at the end of the text', () => {
    // The error ends the old tree: the part before it must still end open there.
    const before = `LOOP.DEFINE\nEND-OF-DEFINITION\nENDSELECT.M\nEND-OF-DEFINITION\nENDTRY.\n1\n""END${'a'.repeat(20_000)}`;
    const next = before.slice(0, 18) + before.slice(20);
    for (const b of [8, 128, 1024]) {
      const p = parser.configure({ bufferLength: b });
      const change = { fromA: 18, toA: 20, fromB: 18, toB: 18 };
      const fragments = TreeFragment.applyChanges(TreeFragment.addTree(p.parse(before)), [change]);
      assert.equal(shape(p.parse(next, fragments)), shape(p.parse(next)), `buffer ${b}`);
    }
  });

  it('reuses no block under pasted blocks that read it otherwise at the depth cap', () => {
    const before = `DO.\nx.\n${'x.\n'.repeat(12)}IF a.\n${' '.repeat(1024)}ENDIF.\nENDDO.\nx.`;
    // Fresh, IF at depth 1000 is a keyword; the old tree has its block at depth 1 (reparse compares).
    for (const bufferLength of [8, 128, 1024]) {
      reparse(before, 0, 'DO.\n'.repeat(999), { p: parser.configure({ bufferLength }) });
    }
  });

  it('reuses no nest of blocks that pasted blocks push over the depth cap', () => {
    // The paste ends well above the cap, but the innermost of the blocks behind it lie below: in a
    // buffer, in trees, and one just at the cap in both.
    for (const [depth, above, p] of [
      [540, 490, parser],
      [700, 450, TINY],
      [1000, 1, TINY],
    ] as const) {
      // A header of several tokens: Lezer reuses it without its block too.
      const open = 'DO 3 TIMES.\n';
      const nest = `${open.repeat(depth)}x.\n${'ENDDO.\n'.repeat(depth)}`;
      reparse(`${'x.\n'.repeat(12)}${nest}`, 0, open.repeat(above), { p });
    }
  });

  it('reuses nothing that the second of two changes is in, wherever the first moves it', () => {
    // The code between the two stands at another place in the old tree.
    const block = `IF a = b.\n${FAR}ENDIF.\n`;
    const text = `${FAR.repeat(10)}${block}${FAR.repeat(10)}`;
    const at = text.indexOf('b.');
    for (const first of [
      { from: 0, to: FAR.length * 3, insert: '' },
      { from: 0, to: 0, insert: FAR.repeat(9) },
    ]) {
      const next = edited(text, [first, { from: at, to: at + 1, insert: '1' }]);
      const old = TreeFragment.addTree(TINY.parse(text));
      const tree = TINY.parse(next.text, TreeFragment.applyChanges(old, next.changes));
      assert.equal(shape(tree), shape(TINY.parse(next.text)));
    }
  });

  it('reuses nothing behind a change in the blanks before the first statement', () => {
    // There is no period before the change. What the insertion moves reads otherwise at its place.
    const text = `${' '.repeat(200)}${'x.\n1.\n'.repeat(20)}`;
    reparse(text, 150, 'y.\n', { p: TINY });
  });

  it('looks for the last period before a change from there, not from the end of the text', (t) => {
    const steps = t.mock.method(TreeCursor.prototype, 'prev');
    reparse('x = 1.\n'.repeat(1000), 3500, '\n');
    assert.ok(steps.mock.callCount() < 10, `${steps.mock.callCount()} steps`);
  });

  it('looks for the last period before each of many changes in its own stretch', (t) => {
    // A change in every line of a run of comments, which has no period to find.
    const text = `*${'c'.repeat(158)}\n`.repeat(256);
    const changes = Array.from({ length: 256 }, (_, i) => {
      const at = i * 160 + 1;
      return { fromA: at, toA: at + 1, fromB: at, toB: at + 1 };
    });
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(text)), changes);
    const next = text.replaceAll('*c', '*d');
    const steps = t.mock.method(TreeCursor.prototype, 'prev');
    const tree = parser.parse(next, fragments);
    // Back to the text start for each, they were 32,000.
    assert.ok(steps.mock.callCount() < 4 * changes.length, `${steps.mock.callCount()} steps`);
    assert.equal(shape(tree), shape(parser.parse(next)));
  });

  it('reuses the code behind a structure', () => {
    const structure = 'DATA BEGIN OF s.\nDATA a TYPE i.\nDATA END OF s.\n';
    const insert = 'x = 1.\n';
    const { starts } = reparse(structure + FAR.repeat(3), 0, insert, { p: TINY });
    assert.ok(starts.some((start) => start >= insert.length + structure.length));
  });

  it('opens the block of a header reused without its block', () => {
    // In a new LOOP, the code behind the old one stands in another block than before, but the code
    // behind its header still in a LOOP: only the header is reused. AT needs the loop around it.
    const inner = `LOOP AT t INTO s.\n  x = 1.\n${FAR}ENDLOOP.\n`;
    const outer = 'LOOP AT u INTO t.\n';
    const { starts } = reparse(`${FAR}${inner}AT NEW a.\nENDAT.\nENDLOOP.\n`, 0, outer, {
      p: TINY,
    });
    assert.ok(starts.includes(outer.length + FAR.length), 'header');
  });

  it('reads the word after a reused template as one after an operand', () => {
    // The text of a template gives no tokens. EQ is an operator only after an operand. SELECT ends
    // the statement by what follows up to the change, so it is not reused with the template.
    const template = '|abc def ghi|';
    const before = FAR.repeat(4);
    const text = `${before}${template} EQ b\nSELECT * FROM t INTO s WHERE a = 1.\n`;
    const { ranges } = reparse(text, text.length, 'x', { p: TINY });
    assert.deepEqual(ranges.at(-1), [before.length, before.length + template.length]);
  });

  it('reuses no part of a statement', () => {
    // Its start tells how the rest reads: `value` is a column of a list only in ABAP SQL.
    for (let count = 4; count < 24; count++) {
      const columns = 'value AS a, type AS b, '.repeat(count);
      reparse(`SELECT ${columns}c FROM t INTO TABLE @r.\n`, 0, 'x', { p: TINY });
    }
  });

  it('reuses no part of a run of statements that ends inside one', () => {
    // The parser reads each of these bodies as one run of tokens, whose parts end anywhere: the next
    // word would read as the start of a statement.
    const macro = [
      'data type type i.',
      'types: begin of &1, a type i, end of &1.',
      'sort &1 by name.',
    ];
    const sql = [
      'open c1 for select a, name into :b from t where type = 1.',
      'fetch c1 into :type.',
    ];
    for (const [head, lines, foot] of [
      ['DATA BEGIN OF s.', ['DATA data TYPE type.', 'DATA type TYPE value.'], 'DATA END OF s.'],
      ['DEFINE m.', macro, 'END-OF-DEFINITION.'],
      ['EXEC SQL.', sql, 'ENDEXEC.'],
    ] as const) {
      for (let count = 4; count < 24; count++) {
        const body = Array.from({ length: count }, (_, i) => `  ${lines[i % lines.length]}\n`);
        for (const bufferLength of [8, 32]) {
          const p = parser.configure({ bufferLength });
          reparse(`${head}\n${body.join('')}${foot}\n`, head.length, ' a', { p });
        }
      }
    }
  });

  it('parses embedded non-zero and multi-range inputs consistently', () => {
    const prefix = '/* header */\n';
    const part1 = 'IF a = 1.\n  x = 1.\n';
    const gap = '<<<ignored>>>';
    const part2 = 'ENDIF.\n';
    const full = prefix + part1 + gap + part2;
    const single = parser.parse(part1 + part2);
    const ranged = parser.parse(
      full,
      [],
      [
        { from: prefix.length, to: prefix.length + part1.length },
        { from: prefix.length + part1.length + gap.length, to: full.length },
      ],
    );
    assert.equal(ranged.toString(), single.toString());
  });

  it('matches a fresh parse across CRLF edits', () => {
    const before =
      'CLASS c IMPLEMENTATION.\r\n  METHOD m.\r\n    x = 1.\r\n  ENDMETHOD.\r\nENDCLASS.\r\n';
    const at = before.indexOf('x = 1.');
    const insert = '" comment\r\n    y = 2.\r\n    ';
    const after = before.slice(0, at) + insert + before.slice(at);
    const old = parser.parse(before);
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old), [
      { fromA: at, toA: at, fromB: at, toB: at + insert.length },
    ]);
    assert.equal(shape(parser.parse(after, fragments)), shape(parser.parse(after)));
  });
});

// The patch's third fix (patches/README.md) only makes reuse faster; the unpatched run skips it.
const unpatched = process.env.LEZER_LR_UNPATCHED ? 'needs the @lezer/lr patch' : false;

describe('Lezer fragment cursor (patched)', { skip: unpatched }, () => {
  it('reuses as much after a deletion with the fragment before it as without', () => {
    // FragmentCursor.nodeAt kept the next node start of the fragment before a deletion, which
    // lies further on in the fragment after it (a smaller offset): it skipped the nodes between.
    const doc = `CLASS c IMPLEMENTATION.\n${Array.from({ length: 800 }, (_, i) => method(i)).join('')}ENDCLASS.\n`;
    // Lezer's own parse, without the fragments src/index.ts trims.
    const lezer = parser.configure({});
    lezer.createParse = LRParser.prototype.createParse;
    const old = lezer.parse(doc);
    const oldNodes = nodesOf(old);
    const reused = (tree: Tree, from: number) =>
      reusedRanges(tree, oldNodes)
        .filter(([start]) => start >= from)
        .reduce((n, [start, end]) => n + end - start, 0);
    for (const at of [3862, 8172, 13344]) {
      const next = doc.slice(0, at) + doc.slice(at + 2000);
      const change = { fromA: at, toA: at + 2000, fromB: at, toB: at };
      const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old), [change]);
      const after = fragments[1]!.from;
      assert.equal(
        reused(lezer.parse(next, fragments), after),
        reused(lezer.parse(next, fragments.slice(1)), after),
        `deletion at ${at}`,
      );
    }
  });

  it('matches fresh parse when an outer block changes branch eligibility around an inner ELSE', () => {
    const pad = 'x = 1.\n'.repeat(30);
    const rest = `\nIF b.\nELSE.\n${pad}ELSE.\n${pad}ENDIF.\nENDIF.\nENDDO.\n${pad}`;
    const p = parser.configure({ bufferLength: 128 });
    const before = `DO. DO.${rest}`;
    const after = `DO. IF a.${rest}`;
    const old = p.parse(before);
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old), [
      { fromA: 4, toA: 7, fromB: 4, toB: 9 },
    ]);
    assert.equal(shape(p.parse(after, fragments)), shape(p.parse(after)));
  });
});
