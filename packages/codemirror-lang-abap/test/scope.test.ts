import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';

import { declarationHover } from '../src/hover.ts';
import { abap, abapHover, abapOccurrences } from '../src/index.ts';
import { declarationOf, nameAt, occurrences } from '../src/scope.ts';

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

/** A state of `text` with its finished parse tree (an update moves it into the state). */
function parsed(text: string): EditorState {
  const created = EditorState.create({ doc: text, extensions: abap() });
  ensureSyntaxTree(created, text.length, 5000);
  return created.update({}).state;
}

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

  it('is an editor extension', () => {
    assert.ok(abapOccurrences());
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

  it('is an editor extension', () => {
    assert.ok(abapHover());
  });
});
