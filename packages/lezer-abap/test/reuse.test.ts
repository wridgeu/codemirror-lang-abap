import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Input, Tree, TreeBuffer, TreeCursor, TreeFragment } from '@lezer/common';
import { LRParser } from '@lezer/lr';

import { parser } from '../src/index.ts';
import { lineInput, shape } from './shape.ts';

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

/** Whether `node` holds an error node. */
function holdsError(node: Node) {
  if (node instanceof Tree) {
    let found = false;
    node.iterate({ enter: (n) => !(found ||= n.type.isError) });
    return found;
  }
  return node.buffer.some((type, i) => i % 4 === 0 && type === 0);
}

/** Ranges of the nodes of `tree` that come from `old`, outermost only. */
function reusedRanges(tree: Tree, old: Set<Node>, pos = 0, out: [number, number][] = []) {
  for (const [i, child] of tree.children.entries()) {
    const start = pos + tree.positions[i]!;
    if (old.has(child)) {
      assert.ok(!holdsError(child), `reused an error at ${start}`);
      out.push([start, start + child.length]);
    } else if (child instanceof Tree) reusedRanges(child, old, start, out);
  }
  return out;
}

const method = (i: number) =>
  `  METHOD m${i}.\n    IF a = ${i}.\n      x = y + ${i}.\n    ENDIF.\n  ENDMETHOD.\n`;

/** A closer without opener, an error node, with `gap` characters up to the next one. */
const closer = (gap: number) => `ENDIF.\n  x = ${'y'.repeat(gap - 10)}.\n`;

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

  it('reuses nodes around syntax errors, but no node that holds one', () => {
    const broken = doc.replace(
      '    ENDIF.\n  ENDMETHOD.\n  METHOD m25.',
      '  ENDMETHOD.\n  METHOD m25.',
    );
    const at = broken.indexOf('x = y + 55');
    const errorAt = broken.indexOf('METHOD m25');
    const { starts, tree } = reparse(broken, at, ' ');
    assert.ok(tree.toString().includes('⚠'));
    assert.ok(starts.some((s) => s < errorAt - 500));
    assert.ok(starts.some((s) => s > errorAt && s < at - 500));
    assert.ok(starts.some((s) => s > at + 100));
  });

  it('reuses no node holding an error after a change that moves the text', () => {
    const broken = doc.replace(
      '    ENDIF.\n  ENDMETHOD.\n  METHOD m60.',
      '  ENDMETHOD.\n  METHOD m60.',
    );
    const at = broken.indexOf('x = y + 20');
    const p = parser.configure({ bufferLength: 8 });
    const { starts } = reparse(broken, at, `\n${'    x = 1.\n'.repeat(30)}`, { p });
    assert.ok(starts.some((s) => s > broken.indexOf('METHOD m60')));
  });

  it('hands Lezer no fragment between error nodes that holds no node to reuse', (t) => {
    // Closers without opener are an error node each; the comment between two is a tree, but a token.
    const closers = `ENDIF.\n* ${'c'.repeat(60)}\n`.repeat(300);
    const text = `${closers}${doc}${closers}${doc}${closers}`;
    const second = text.lastIndexOf('CLASS c');
    const at = text.lastIndexOf('x = y + 40');
    const lezer = t.mock.method(LRParser.prototype, 'createParse');
    const { starts } = reparse(text, at, ' ');
    // The reparse is the second of three parses: it gets the first class, and the second class
    // before and after the change.
    const fragments = lezer.mock.calls.map((call) => call.arguments[1].length);
    assert.deepEqual(fragments, [0, 3, 0]);
    assert.ok(
      starts.some((s) => s < second),
      'first class',
    );
    assert.ok(
      starts.some((s) => s > second && s < at),
      'before',
    );
    assert.ok(
      starts.some((s) => s > at),
      'after',
    );
  });

  it('hands Lezer no part between errors that is too short to reuse a node from', (t) => {
    const dense = closer(50).repeat(30) + closer(51).repeat(30);
    const createParse = t.mock.method(LRParser.prototype, 'createParse');
    reparse(dense, dense.indexOf('\n'), ' ', { p: parser.configure({ bufferLength: 8 }) });
    const fragments = createParse.mock.calls[1]!.arguments[1];
    // Lezer keeps 25 characters clear at both ends: 51 characters can hold a node, 50 cannot.
    assert.deepEqual(
      fragments.map((f) => f.to - f.from),
      Array.from({ length: 30 }, () => 51),
    );
  });

  it('hands Lezer the text before an error node up to it', (t) => {
    // Lezer keeps the short statements of the form and the stray ENDIF in one buffer.
    const text = `${doc}FORM f.\n${'x = 1.\n'.repeat(20)}ENDIF.\nENDFORM.\n${doc}`;
    const createParse = t.mock.method(LRParser.prototype, 'createParse');
    reparse(text, text.lastIndexOf('x = y + 40'), ' ');
    const [first] = createParse.mock.calls[1]!.arguments[1];
    assert.equal(first!.to, text.indexOf('ENDIF.\nENDFORM'));
  });

  it('restarts reuse right behind the statement after the change', () => {
    // Tiny buffers make every block a tree, so reuse can start at any statement.
    const p = parser.configure({ bufferLength: 8 });
    const at = doc.indexOf('x = y + 40');
    const { starts } = reparse(doc, at, ' ', { p });
    const next = doc.indexOf('ENDIF.', at) + 'ENDIF.'.length;
    assert.ok(
      starts.some((s) => s > at && s <= next + 60),
      'close behind',
    );
  });

  it('reuses the statements behind a bracket the change leaves open', () => {
    // The period of the statement ends the bracket: the rest of the document is as it was.
    const p = parser.configure({ bufferLength: 8 });
    const at = doc.indexOf('y + 40');
    for (const insert of ['f( ', 'lt[ ', '|{ ', 'VALUE #( ( ']) {
      const { starts } = reparse(doc, at, insert, { p });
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
    const { ranges } = reparse(commented, at, 'x', { p: parser.configure({ bufferLength: 8 }) });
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
    // The paste ends well above the cap, but the innermost of the 700 blocks behind it lie below.
    const nest = `${'DO.\n'.repeat(700)}x.\n${'ENDDO.\n'.repeat(700)}`;
    reparse(`${'x.\n'.repeat(12)}${nest}`, 0, 'DO.\n'.repeat(450));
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

  // A word reads by the tokens before it, also by those in a reused node. TINY makes small nodes
  // trees, which Lezer can reuse, and FAR is code to keep them clear of a change or an error.
  const TINY = parser.configure({ bufferLength: 8 });
  const FAR = 'x = 1. y = 2. z = 3. x = 4. y = 5.\n';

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
    // The text of a template gives no tokens. EQ is an operator only after an operand.
    const { starts } = reparse(`${FAR}|abc| EQ ${'b'.repeat(30)}.\nENDDO.\n`, 1, ' ', { p: TINY });
    assert.ok(starts.includes(FAR.length + 1), 'template');
  });

  it('recovers from a syntax error as a fresh parse does', () => {
    // No CATCH after CLEANUP: Lezer tries to end the new TRY there and to drop the CATCH, and
    // decides five steps later. `CATCH cx.` is a statement of the old tree, but no single step.
    const text = `METHOD m.\n${FAR}  CLEANUP.\n  CATCH cx.\nENDMETHOD.\n`;
    reparse(text, text.indexOf(FAR), 'TRY. ', { p: TINY });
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
});
