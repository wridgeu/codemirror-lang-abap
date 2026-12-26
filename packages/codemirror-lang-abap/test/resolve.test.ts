import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { goToAbapDeclaration } from 'codemirror-lang-abap';

import { abapCompletion } from '../src/complete.ts';
import { declarationHover } from '../src/hover.ts';
import { nameFrom } from '../src/nodes.ts';
import { declarationOf, nameAt, occurrences } from '../src/references.ts';
import { membersAfter } from '../src/resolve.ts';
import { globalPart, placeAt, scopeKept, scopeOf } from '../src/scope.ts';
import { at, complete, inMethod, labels, linked, names, options } from './marked.ts';
import { parsed } from './parsed.ts';

/** The occurrences of the name at the mark, as `line:column` (lines from 1). */
function marks(source: string): string[] {
  const { state, pos } = at(source);
  const node = nameAt(state, pos);
  assert.ok(node, 'a name at the mark');
  return occurrences(state, node).map((n) => {
    const line = state.doc.lineAt(n.from);
    return `${line.number}:${nameFrom(n) - line.from}`;
  });
}

/** The declaration of the name at the mark, as `line: text from the name on`. */
function declared(source: string): string | null {
  const { state, pos } = at(source);
  const node = nameAt(state, pos);
  const declaration = node && declarationOf(state, node);
  if (!declaration) return null;
  const line = state.doc.lineAt(declaration.from);
  return `${line.number}: ${state.sliceDoc(declaration.from, line.to)}`;
}

/** `text` with the cursor mark after the `nth` (from 0) `word` in it. */
function mark(text: string, word: string, nth = 0): string {
  let from = -1;
  for (let i = 0; i <= nth; i++) from = text.indexOf(word, from + 1);
  assert.ok(from >= 0, `${word} ${nth}`);
  return `${text.slice(0, from + word.length)}§${text.slice(from + word.length)}`;
}

/** `template` with `use` in place of `place` (`@@`), and its other places (`@x@`) left empty. */
const put = (template: string, use: string, place = '@@') =>
  template.replace(place, use).replaceAll(/@\w*@/gu, '');

/** A structure `name` of one component `comp`, after DATA or TYPES. */
const struct = (name: string, comp: string) => `BEGIN OF ${name}, ${comp} TYPE i, END OF ${name}.`;

describe('method parameters', () => {
  const methods = [
    'DATA val TYPE i.',
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS a IMPORTING val TYPE string.',
    '    METHODS b IMPORTING val TYPE i.',
    'ENDCLASS.',
    'CLASS lcl IMPLEMENTATION.',
    '  METHOD a.',
    '    WRITE val.',
    '  ENDMETHOD.',
    '  METHOD b.',
    '    WRITE val.',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'START-OF-SELECTION.',
    '  val = 1.',
  ].join('\n');

  it('are names of their method only, from a use and from the declaration', () => {
    assert.deepEqual(marks(mark(methods, 'val', 3)), ['4:24', '9:10']);
    assert.deepEqual(marks(mark(methods, 'val', 1)), ['4:24', '9:10']);
    assert.equal(declared(mark(methods, 'val', 3)), '4: val TYPE string.');
  });

  it('do not take a global name of the same spelling', () => {
    assert.deepEqual(marks(mark(methods, 'val', 5)), ['1:5', '16:2']);
  });

  it('are found in a method whose header has a comment before its name', () => {
    const source = [
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS m IMPORTING p TYPE i.',
      'ENDCLASS.',
      'CLASS c IMPLEMENTATION.',
      '  METHOD " comment',
      '    m.',
      '    WRITE p.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.deepEqual(marks(mark(source, 'p', 1)), ['3:24', '8:10']);
  });

  it('are not looked for when the name is a procedure’s own', () => {
    const source = [
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS m IMPORTING p TYPE i.',
      'ENDCLASS.',
      'CLASS c IMPLEMENTATION.',
      '  METHOD m.',
      '    DATA lv TYPE i.',
      '    lv = p.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const read = (word: string) => {
      const { state, pos } = at(mark(source, word));
      const node = nameAt(state, pos);
      assert.ok(node);
      const tree = syntaxTree(state);
      const isRead = () =>
        [tree.topNode.firstChild!, tree.topNode.lastChild!].map((block) => scopeKept(tree, block));
      assert.deepEqual(isRead(), [false, false]);
      occurrences(state, node);
      return isRead();
    };
    // For a parameter the definition's scope is read, for a local name neither the definition's
    // nor the implementation's, whose scope would index all its methods.
    assert.deepEqual(read('lv = p'), [true, false]);
    assert.deepEqual(read('DATA lv'), [false, false]);
  });

  it('are those of the redefined method in a redefinition', () => {
    const source = [
      'CLASS lsup DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS pm IMPORTING px TYPE i.',
      'ENDCLASS.',
      'CLASS lsub DEFINITION INHERITING FROM lsup.',
      '  PUBLIC SECTION.',
      '    METHODS pm REDEFINITION.',
      'ENDCLASS.',
      'CLASS lsup IMPLEMENTATION.',
      '  METHOD pm.',
      '    WRITE px.',
      '  ENDMETHOD.',
      'ENDCLASS.',
      'CLASS lsub IMPLEMENTATION.',
      '  METHOD pm.',
      '    WRITE px§.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.deepEqual(marks(source), ['3:25', '11:10', '16:10']);
  });

  it('are named in calls: `m( p = 1 )`, `NEW c( p = 1 )`, and components in `VALUE t( c = 1 )`', () => {
    const source = [
      'TYPES: BEGIN OF ty, comp TYPE i, END OF ty.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS constructor IMPORTING iv_c TYPE i.',
      '    METHODS run IMPORTING iv_n TYPE i.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  DATA(lo) = NEW lcl( iv_c = 1 ).',
      '  lo->run( iv_n = 2 ).',
      '  lo->run( EXPORTING iv_n = 3 ).',
      '  DATA(ls) = VALUE ty( comp = 4 ).',
    ].join('\n');
    assert.deepEqual(marks(mark(source, 'iv_n')), ['5:26', '9:11', '10:21']);
    assert.equal(declared(mark(source, 'iv_c', 1)), '4: iv_c TYPE i.');
    assert.equal(declared(mark(source, 'comp', 1)), '1: comp TYPE i, END OF ty.');
  });

  it('name a class’s type in a qualified constructor: `CONV lcl=>ty( )`, its components', () => {
    const source = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    TYPES ty TYPE i.',
      '    TYPES: BEGIN OF st, comp TYPE i, END OF st.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  DATA(a) = CONV lcl=>ty( 1 ).',
      '  DATA(b) = VALUE lcl=>st( comp = 2 ).',
      '  DATA(c) = REF lcl=>ty( a ).',
    ].join('\n');
    assert.equal(declared(mark(source, 'ty', 1)), '3: ty TYPE i.');
    assert.deepEqual(marks(mark(source, 'ty', 1)), ['3:10', '7:22', '9:21']);
    assert.equal(declared(mark(source, 'st', 1)), '4: st, comp TYPE i, END OF st.');
    assert.equal(declared(mark(source, 'comp', 1)), '4: comp TYPE i, END OF st.');
  });
});

describe('namespaces', () => {
  it('keep a subroutine apart from a data object of its name', () => {
    const source = [
      'DATA foo TYPE i.',
      'FORM foo.',
      '  WRITE foo.',
      'ENDFORM.',
      'START-OF-SELECTION.',
      '  PERFORM foo.',
    ].join('\n');
    assert.equal(declared(mark(source, 'foo', 3)), '2: foo.');
    assert.deepEqual(marks(mark(source, 'foo', 3)), ['2:5', '6:10']);
    assert.deepEqual(marks(mark(source, 'foo', 2)), ['1:5', '3:8']);
  });

  it('keep a type apart from a data object of its name', () => {
    const source = [
      'TYPES foo TYPE i.',
      'DATA foo TYPE foo.',
      'DATA bar TYPE STANDARD TABLE OF foo WITH EMPTY KEY.',
      'DATA(baz) = VALUE foo( ).',
      'DATA qux TYPE i VALUE foo.',
      'WRITE foo.',
    ].join('\n');
    assert.equal(declared(mark(source, 'foo', 2)), '1: foo TYPE i.');
    assert.equal(declared(mark(source, 'foo', 3)), '1: foo TYPE i.');
    assert.equal(declared(mark(source, 'foo', 4)), '1: foo TYPE i.');
    assert.equal(declared(mark(source, 'foo', 5)), '2: foo TYPE foo.');
    assert.deepEqual(marks(mark(source, 'foo', 6)), ['2:5', '5:22', '6:6']);
  });

  it('read a name where only a class stands as a class, not as data of its name', () => {
    const source = [
      'CLASS lcl DEFINITION.',
      'ENDCLASS.',
      'CLASS lcx DEFINITION INHERITING FROM cx_static_check.',
      'ENDCLASS.',
      'DATA lcl TYPE i.',
      'DATA lcx TYPE i.',
      'CLASS sub DEFINITION INHERITING FROM lcl FRIENDS cx_a lcl.',
      '  PUBLIC SECTION.',
      '    METHODS h FOR EVENT fired OF lcl RAISING lcx.',
      '    METHODS i RAISING cx_a lcx RESUMABLE(lcx).',
      'ENDCLASS.',
      'FORM f RAISING cx_a lcx.',
      '  TRY.',
      '    CATCH lcx.',
      '    CATCH cx_a lcx INTO DATA(e).',
      '    CATCH BEFORE UNWIND cx_a lcx.',
      '  ENDTRY.',
      'ENDFORM.',
      'DATA t TYPE STANDARD TABLE OF i WITH EMPTY KEY.',
      'DELETE t FROM lcl.',
      "MESSAGE 'x' TYPE 'E' RAISING lcx.",
    ].join('\n');
    for (const nth of [2, 3, 4])
      assert.equal(declared(mark(source, 'lcl', nth)), '1: lcl DEFINITION.');
    const lcx = '3: lcx DEFINITION INHERITING FROM cx_static_check.';
    for (const nth of [2, 3, 4, 5, 6, 7, 8]) assert.equal(declared(mark(source, 'lcx', nth)), lcx);
    assert.deepEqual(marks(mark(source, 'lcl', 1)), ['5:5', '20:14']);
    assert.deepEqual(marks(mark(source, 'lcx', 1)), ['6:5', '21:29']);
  });

  it('read what follows TYPE in a declaration as a type, never as data of its name', () => {
    const source = [
      'DATA matnr TYPE matnr.',
      'DATA: BEGIN OF ls, matnr TYPE matnr, END OF ls.',
      'FORM f USING p TYPE matnr.',
      'ENDFORM.',
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS m IMPORTING p TYPE TABLE OF matnr.',
      'ENDCLASS.',
      'WRITE matnr.',
    ].join('\n');
    for (const nth of [1, 3, 4, 5]) assert.equal(declared(mark(source, 'matnr', nth)), null);
    assert.deepEqual(marks(mark(source, 'matnr')), ['1:5', '9:6']);
  });

  it('read what follows TYPE as data where it takes data, also where a type has the name', () => {
    const uses = [
      'CREATE DATA lr TYPE HANDLE t§.',
      'ASSIGN a TO <f> CASTING TYPE HANDLE t§.',
      'ASSIGN a TO <f> TYPE t§.',
      'MESSAGE text TYPE t§.',
      'MESSAGE ID a TYPE t§ NUMBER 1.',
      'RAISE EXCEPTION TYPE lcx MESSAGE ID a TYPE t§ NUMBER 1.',
      'x = COND #( WHEN a = 1 THEN 1 ELSE THROW lcx( MESSAGE ID a TYPE t§ NUMBER 1 ) ).',
      'DESCRIBE FIELD a TYPE t§.',
      'OPEN DATASET a FOR INPUT IN BINARY MODE TYPE t§.',
      'INSERT REPORT a FROM lt PROGRAM TYPE t§.',
      'CASE TYPE OF t§.\nENDCASE.',
    ];
    for (const use of uses)
      assert.equal(declared(`DATA t TYPE c.\nTYPES t TYPE i.\n${use}`), '1: t TYPE c.', use);
  });

  it('read what follows TYPE as a type elsewhere, never as data of its name', () => {
    const uses = [
      'CREATE DATA lr TYPE t§.',
      'CREATE DATA lr TYPE STANDARD TABLE OF t§.',
      'CREATE OBJECT lo TYPE t§.',
      'ASSIGN a TO <f> CASTING TYPE t§.',
      'RAISE EXCEPTION TYPE t§.',
      'RAISE SHORTDUMP TYPE t§.',
      'x = REDUCE #( INIT n TYPE t§ FOR wa IN lt NEXT n = wa ).',
      'CASE TYPE OF a.\n  WHEN TYPE t§.\nENDCASE.',
      'SELECTION-SCREEN BEGIN OF LINE.\nPARAMETERS p TYPE t§.\nSELECTION-SCREEN END OF LINE.',
    ];
    for (const use of uses) {
      assert.equal(declared(`DATA t TYPE c.\n${use}`), null, use);
      assert.equal(declared(`DATA t TYPE c.\nTYPES t TYPE i.\n${use}`), '2: t TYPE i.', use);
    }
  });
});

describe('procedure names', () => {
  const source = [
    'DATA n TYPE i.',
    'FORM test.',
    '  WRITE n.',
    '  @@',
    '  DATA n TYPE i.',
    '  WRITE n.',
    'ENDFORM.',
  ].join('\n');

  it('count from their declaration on: before it a global name of theirs counts', () => {
    assert.equal(declared(mark(source, 'n', 1)), '1: n TYPE i.');
    assert.deepEqual(marks(mark(put(source, ''), 'n', 1)), ['1:5', '3:8']);
    assert.deepEqual(marks(mark(put(source, ''), 'n', 3)), ['5:7', '6:8']);
  });

  it('occur alike only where the same of their declarations in each namespace come before', () => {
    const typed = [
      'DATA xx TYPE i.',
      'FORM foo.',
      '  WRITE xx.',
      '  DATA xx TYPE i.',
      '  WRITE xx.',
      '  TYPES xx TYPE string.',
      '  WRITE xx.',
      'ENDFORM.',
    ].join('\n');
    assert.deepEqual(marks(mark(typed, 'xx', 1)), ['1:5', '3:8']);
    assert.deepEqual(marks(mark(typed, 'xx', 3)), ['4:7', '5:8', '7:8']);
  });

  it('are typed by what is declared before them, not by a later declaration', () => {
    for (const [global, local, later] of [
      [`TYPES: ${struct('ty', 'aa')}`, 'DATA ls TYPE ty.', `TYPES: ${struct('ty', 'bb')}`],
      [`DATA: ${struct('gs', 'aa')}`, 'DATA ls LIKE gs.', `DATA: ${struct('gs', 'bb')}`],
      [
        `DATA: ${struct('gs', 'aa')}\nDATA gt LIKE STANDARD TABLE OF gs WITH EMPTY KEY.`,
        'LOOP AT gt INTO DATA(ls).\n  ENDLOOP.',
        'DATA gt TYPE string.',
      ],
    ]) {
      const lines = [global, 'FORM foo.', `  ${local}`, `  ${later}`, '  WRITE ls-aa.', 'ENDFORM.'];
      const text = lines.join('\n');
      assert.match(declared(mark(text, 'ls-aa')) ?? '', /^1: aa TYPE i/u);
      assert.deepEqual(labels(mark(text, 'ls-')), ['aa']);
    }
  });

  it('count from the end of their statement when declared inline', () => {
    const inline = [
      'DATA xx TYPE i.',
      'DATA zz TYPE i.',
      'DATA tt TYPE STANDARD TABLE OF i WITH EMPTY KEY.',
      'FIELD-SYMBOLS <fs> TYPE i.',
      'FORM foo.',
      '  DATA(xx) = xx + 1.',
      '  FINAL(yy) = xx.',
      '  LOOP AT tt INTO DATA(zz) WHERE table_line > zz.',
      '    WRITE zz.',
      '  ENDLOOP.',
      '  ASSIGN <fs> TO FIELD-SYMBOL(<fs>).',
      '  WRITE <fs>.',
      'ENDFORM.',
    ].join('\n');
    assert.deepEqual(marks(mark(inline, 'xx', 2)), ['1:5', '6:13']);
    assert.deepEqual(marks(mark(inline, 'xx', 3)), ['6:7', '7:14']);
    assert.deepEqual(marks(mark(inline, 'zz', 2)), ['2:5', '8:46']);
    assert.deepEqual(marks(mark(inline, 'zz', 3)), ['8:23', '9:10']);
    assert.deepEqual(marks(mark(inline, '<fs>', 1)), ['4:14', '11:9']);
    assert.deepEqual(marks(mark(inline, '<fs>', 3)), ['11:30', '12:8']);
  });

  it('count from the GROUP BY of a LOOP on when declared inline as its line', () => {
    linked(
      'DATA «ls» TYPE i.',
      'FORM foo.',
      '  LOOP AT lt INTO DATA(ls) WHERE a = ‹ls› GROUP BY ( a = ls-a s = GROUP SIZE ) INTO DATA(g).',
      '    LOOP AT GROUP g INTO ls GROUP BY ls-b.',
    );
    linked(
      'DATA g LIKE LINE OF lt.',
      'FORM foo.',
      '  LOOP AT lt INTO DATA(«ls») WHERE a = ls GROUP BY ( a = ‹ls›-a b = g-b ) INTO DATA(g).',
      '    LOOP AT GROUP g INTO ‹ls› GROUP BY ‹ls›-b.',
    );
    linked(
      'DATA «g» LIKE LINE OF lt.',
      'FORM foo.',
      '  LOOP AT lt INTO DATA(ls) GROUP BY ( a = ls-a b = ‹g›-b ) INTO DATA(g).',
      '    WRITE g-a.',
    );
    const lt = `TYPES: ${struct('ty', 'aa')}\nDATA lt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.`;
    assert.deepEqual(labels(`${lt}\nFORM foo.\nLOOP AT lt INTO DATA(ls) GROUP BY ls-§`), ['aa']);
  });

  it('count from the end of a SELECT on, not from its GROUP BY', () => {
    linked(
      'DATA «n» TYPE i.',
      'FORM foo.',
      '  SELECT a INTO @DATA(n) FROM t GROUP BY a HAVING a > @‹n›.',
      '    WRITE n.',
      '  ENDSELECT.',
      'ENDFORM.',
    );
  });

  it('count from the end of their item, so their own typing reads a farther name', () => {
    const own = [
      `DATA: ${struct('foo', 'aa')}`,
      'FORM run.',
      '  DATA foo LIKE foo.',
      '  DATA: bar LIKE foo, baz LIKE bar.',
      '  WRITE: foo, baz-aa.',
      'ENDFORM.',
    ].join('\n');
    assert.match(declared(mark(own, 'foo', 3)) ?? '', /^1: foo, aa TYPE i/u);
    assert.deepEqual(marks(mark(own, 'foo', 3)), ['1:15', '1:38', '3:16']);
    assert.deepEqual(marks(mark(own, 'foo', 2)), ['3:7', '4:17', '5:9']);
    // A chained item sees the items before it, and is typed as they are.
    assert.equal(declared(mark(own, 'bar', 1)), '4: bar LIKE foo, baz LIKE bar.');
    assert.match(declared(mark(own, 'baz-aa')) ?? '', /^1: aa TYPE i/u);
  });

  it('count a structure from its END OF, which names it all the same', () => {
    const nested = [
      'DATA foo TYPE i.',
      'TYPES ty TYPE i.',
      'FORM run.',
      '  DATA: BEGIN OF foo,',
      '          a LIKE foo,',
      '        END OF foo,',
      '        bar LIKE foo.',
      '  TYPES: BEGIN OF ty,',
      '           b TYPE ty,',
      '         END OF ty.',
      '  WRITE: foo-a, bar-a.',
      'ENDFORM.',
    ].join('\n');
    // Its components read the global names, as abaplint does.
    assert.equal(declared(mark(nested, 'foo', 2)), '1: foo TYPE i.');
    assert.deepEqual(marks(mark(nested, 'foo', 2)), ['1:5', '5:17']);
    assert.equal(declared(mark(nested, 'ty', 2)), '2: ty TYPE i.');
    // A later item reads the finished structure, and END OF names it.
    assert.deepEqual(marks(mark(nested, 'foo', 4)), ['4:17', '6:15', '7:17', '11:9']);
    assert.deepEqual(marks(mark(nested, 'foo', 3)), ['4:17', '6:15', '7:17', '11:9']);
    assert.match(declared(mark(nested, 'bar-a')) ?? '', /^5: a LIKE foo/u);
    assert.deepEqual(marks(mark(nested, 'ty', 3)), ['8:18', '10:16']);
  });

  it('are offered from their declaration on', () => {
    const offered = names(put(source, 'DATA m TYPE i.\n  §'));
    assert.deepEqual(
      offered.filter((label) => label === 'm' || label === 'n'),
      ['m', 'n'],
    );
    assert.ok(!names(put(source.replace('  DATA n', '  DATA o'), '§')).includes('o'));
  });
});

describe('host variables', () => {
  const source = [
    'DATA lv TYPE i.',
    'DATA: BEGIN OF ls, comp TYPE i, END OF ls.',
    'SELECT SINGLE a FROM t WHERE b = @ls-comp INTO @lv.',
  ].join('\n');

  it('are names of ABAP SQL, without their @', () => {
    assert.equal(declared(mark(source, 'lv', 1)), '1: lv TYPE i.');
    assert.deepEqual(marks(mark(source, 'lv')), ['1:5', '3:48']);
    assert.deepEqual(marks(mark(source, 'lv', 1)), ['1:5', '3:48']);
    assert.equal(declared(mark(source, 'comp', 1)), '2: comp TYPE i, END OF ls.');
    assert.deepEqual(marks(mark(source, 'ls', 2)), ['2:15', '2:39', '3:34']);
  });

  it('show their declaration on hover over the name', () => {
    const { state, pos } = at(mark(source, 'lv', 1));
    const hover = declarationHover(state, pos);
    assert.equal(hover && state.sliceDoc(hover.from, hover.to), 'lv');
  });
});

describe('names after a selector', () => {
  it('are looked up in what the chain before them gives', () => {
    const source = [
      'DATA count TYPE i.',
      'DATA: BEGIN OF ls, count TYPE i, END OF ls.',
      'CLASS c1 DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA mv TYPE i.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS c2 DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS c1 IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA mv TYPE string.',
      '    DATA o2 TYPE REF TO c2.',
      '    @@',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(put(source, 'me->mv§ = 1.')), '5: mv TYPE i.');
    assert.equal(declared(put(source, 'mv§ = `a`.')), '14: mv TYPE string.');
    assert.equal(declared(put(source, 'o2->run§( ).')), '10: run.');
    assert.equal(declared(put(source, 'ls-count§ = 1.')), '2: count TYPE i, END OF ls.');
    assert.equal(declared(put(source, 'count§ = ls-count.')), '1: count TYPE i.');
  });

  it('occur only where the chain before them resolves alike', () => {
    const source = [
      'DATA count TYPE i.',
      'DATA: BEGIN OF ls, count TYPE i, END OF ls.',
      'DATA ls2 LIKE ls.',
      'count = ls-count + ls2-count.',
    ].join('\n');
    assert.deepEqual(marks(mark(source, 'count', 3)), ['2:19', '4:11', '4:23']);
    assert.deepEqual(marks(mark(source, 'count', 2)), ['1:5', '4:0']);
  });

  it('are those of the class when a global name is spelled alike', () => {
    const source = [
      'DATA mv TYPE i.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA mv TYPE string.',
      '    METHODS a.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD a.',
      "    mv§ = 'x'.",
      '  ENDMETHOD.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  mv = 1.',
    ].join('\n');
    assert.equal(declared(source), '4: mv TYPE string.');
    assert.deepEqual(marks(source), ['4:9', '9:4']);
  });
});

describe('component completion', () => {
  it('offers the components after a structure named like a keyword before a dash', () => {
    for (const name of ['top', 'char', 'abap']) {
      const source = `DATA: BEGIN OF ${name}, comp TYPE i, END OF ${name}.\nSTART-OF-SELECTION.\n  ${name}-§`;
      assert.deepEqual(labels(source), ['comp'], name);
      const typed = complete(source.replace(`${name}-§`, `${name}§`));
      const validFor = typed?.validFor as (text: string) => boolean;
      assert.equal(validFor(`${name}-`), false, `${name}: asks again after the dash`);
    }
  });

  it('follows types named through a class or interface', () => {
    const source = [
      'INTERFACE lif.',
      '  TYPES: BEGIN OF ty_s, a TYPE i, b TYPE i, END OF ty_s.',
      '  TYPES tt_s TYPE STANDARD TABLE OF ty_s WITH EMPTY KEY.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif.',
      '    TYPES: BEGIN OF ty_c, c1 TYPE i, END OF ty_c.',
      '    DATA ms TYPE ty_c.',
      '    DATA mt TYPE lif~tt_s.',
      '    METHODS m.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD m.',
      '@m@',
      '  ENDMETHOD.',
      'ENDCLASS.',
      'DATA lo TYPE REF TO lcl.',
      'START-OF-SELECTION.',
      '@@',
    ].join('\n');
    assert.deepEqual(labels(put(source, 'DATA ls TYPE lcl=>ty_c.\nls-§')), ['c1']);
    assert.deepEqual(labels(put(source, 'DATA ls TYPE lif=>ty_s.\nls-§')), ['a', 'b']);
    assert.deepEqual(labels(put(source, 'lo->ms-§')), ['c1']);
    assert.deepEqual(labels(put(source, 'DATA ls TYPE lif~ty_s.\nls-§', '@m@')), ['a', 'b']);
    assert.deepEqual(labels(put(source, 'LOOP AT mt INTO DATA(l).\nl-§', '@m@')), ['a', 'b']);
  });

  it('reads REFERENCE INTO DATA( ) as a reference to a line', () => {
    const source = [
      'TYPES: BEGIN OF ty, val TYPE i, END OF ty.',
      'DATA rows TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
      'LOOP AT rows REFERENCE INTO DATA(lr).',
      '  @l@',
      'ENDLOOP.',
      'READ TABLE rows INDEX 1 REFERENCE INTO DATA(lr2).',
      '@@',
    ].join('\n');
    assert.deepEqual(labels(put(source, 'lr->§', '@l@')), ['val']);
    assert.deepEqual(labels(put(source, 'lr->*-§', '@l@')), ['val']);
    assert.equal(labels(put(source, 'lr-§', '@l@')), null);
    assert.deepEqual(labels(put(source, 'lr2->§')), ['val']);
    assert.equal(declared(put(source, 'lr2->val§ = 1.')), '1: val TYPE i, END OF ty.');
  });

  it('takes INCLUDE TYPE and INCLUDE STRUCTURE over, with AS and a suffix', () => {
    const source = [
      'TYPES: BEGIN OF ty_a, a1 TYPE i, a2 TYPE i, END OF ty_a.',
      'DATA gs_a TYPE ty_a.',
      'TYPES: BEGIN OF ty_b.',
      '  INCLUDE TYPE ty_a AS grp RENAMING WITH SUFFIX _x.',
      'TYPES: b1 TYPE i.',
      '  INCLUDE STRUCTURE gs_a.',
      'TYPES END OF ty_b.',
      'DATA gs TYPE ty_b.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.deepEqual(labels(put(source, 'gs-§')), ['a1_x', 'a2_x', 'grp', 'b1', 'a1', 'a2']);
    assert.deepEqual(labels(put(source, 'gs-grp-§')), ['a1', 'a2']);
    assert.equal(declared(put(source, 'gs-a2_x§ = 1.')), '1: a2 TYPE i, END OF ty_a.');
  });

  it('reads data references, inline declarations from calls and data, and range tables', () => {
    const source = [
      'TYPES: BEGIN OF ty, a TYPE i, END OF ty.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    CLASS-METHODS create RETURNING VALUE(r) TYPE REF TO lcl.',
      '    DATA attr TYPE i.',
      'ENDCLASS.',
      'DATA lr TYPE REF TO ty.',
      'DATA gs TYPE ty.',
      'DATA gv TYPE i.',
      'SELECT-OPTIONS s_v FOR gv.',
      'RANGES r_v FOR gv.',
      'DATA lt_r TYPE RANGE OF i.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.deepEqual(labels(put(source, 'lr->§')), ['a']);
    assert.deepEqual(labels(put(source, 'lr->*-§')), ['a']);
    const created = put(source, 'DATA(lo) = lcl=>create( ).\n  lo->§');
    assert.deepEqual(labels(created), ['create', 'attr']);
    assert.deepEqual(labels(put(source, 'DATA(v) = gs.\n  v-§')), ['a']);
    const range = ['sign', 'option', 'low', 'high'];
    assert.deepEqual(labels(put(source, 's_v-§')), range);
    assert.deepEqual(labels(put(source, 'r_v-§')), range);
    assert.deepEqual(labels(put(source, 'LOOP AT lt_r INTO DATA(l).\n  l-§')), range);
  });

  it('reads REF constructors as data references', () => {
    const source = [
      'TYPES: BEGIN OF ty, a TYPE i, END OF ty.',
      'DATA gs TYPE ty.',
      'START-OF-SELECTION.',
      '  DATA(lr) = REF ty( gs ).',
      '  DATA(lh) = REF #( gs ).',
      '  @@',
    ].join('\n');
    for (const name of ['lr', 'lh']) {
      assert.deepEqual(labels(put(source, `${name}->§`)), ['a'], name);
      assert.equal(declared(put(source, `WRITE ${name}->a§.`)), '1: a TYPE i, END OF ty.', name);
      assert.equal(labels(put(source, `${name}-§`)), null, name);
      assert.equal(declared(put(source, `WRITE ${name}-a§.`)), null, name);
    }
  });
});

describe('declarations', () => {
  it('reads event handler parameters, which have no type', () => {
    const source = [
      'DATA sender TYPE i.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS on_click FOR EVENT added_function OF cl_salv_events',
      '      IMPORTING e_salv_function sender.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD on_click.',
      '    @@',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const offered = names(put(source, '§'));
    assert.ok(offered.includes('e_salv_function') && offered.includes('sender'), offered.join());
    const use = put(source, 'WRITE e_salv_function§.');
    assert.equal(declared(use), '5: e_salv_function sender.');
    assert.deepEqual(marks(put(source, 'WRITE sender§.')), ['5:32', '9:10']);
  });

  it('reads enumerations, with and without a structure', () => {
    const source = [
      'TYPES: BEGIN OF ENUM ty_e, red, green,',
      '       END OF ENUM ty_e.',
      'TYPES: BEGIN OF ENUM ty_f STRUCTURE c_f, on, off, END OF ENUM ty_f STRUCTURE c_f.',
      'START-OF-SELECTION.',
      '  §',
    ].join('\n');
    const offered = complete(source)?.options.filter((o) => o.boost === 1);
    const shown = offered?.map((o) => `${o.label}:${o.type}`);
    assert.deepEqual(shown?.toSorted(), [
      'c_f:constant',
      'green:constant',
      'red:constant',
      'ty_e:type',
      'ty_f:type',
    ]);
    assert.deepEqual(labels(source.replace('§', 'c_f-§')), ['on', 'off']);
    assert.equal(declared(source.replace('§', 'DATA(x) = green§.')), '1: green,');
  });

  it('finds a class at its definition, not its forward declaration', () => {
    const source = [
      'CLASS lcl DEFINITION DEFERRED.',
      'DATA lo TYPE REF TO lcl.',
      'CLASS lcl DEFINITION.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  lo = NEW lcl§( ).',
    ].join('\n');
    assert.equal(declared(source), '3: lcl DEFINITION.');
    assert.deepEqual(marks(source), ['1:6', '2:20', '3:6', '6:11']);
  });

  it('finds the members of a class inside an enhancement', () =>
    linked(
      'WRITE 1.',
      'ENHANCEMENT 1 zenh.',
      'CLASS lcl DEFINITION.',
      'PUBLIC SECTION.',
      'DATA «a» TYPE i.',
      'ENDCLASS.',
      'ENDENHANCEMENT.',
      'DATA lo TYPE REF TO lcl.',
      'lo->‹a› = 1.',
    ));

  it('offers macros, and a name once whatever its case', () => {
    const source =
      'DATA lv_a TYPE i.\nDATA LV_A2 TYPE i.\nDEFINE mac.\nEND-OF-DEFINITION.\nFORM f.\n  DATA LV_A TYPE i.\n  §\nENDFORM.';
    const offered = names(source);
    assert.ok(offered.includes('mac'), offered.join());
    assert.equal(
      offered.filter((label) => label.toLowerCase() === 'lv_a').length,
      1,
      offered.join(),
    );
  });

  it('shows the declaration of a component on hover', () => {
    const { state, pos } = at('DATA: BEGIN OF ls, count TYPE i, END OF ls.\nls-co§unt = 1.');
    assert.equal(declarationHover(state, pos)?.text, 'DATA: BEGIN OF ls, count TYPE i, END OF ls.');
  });
});

describe('member visibility', () => {
  const classes = [
    'CLASS lcl DEFINITION FRIENDS lfriend.',
    '  PUBLIC SECTION.',
    '    METHODS pub.',
    '  PROTECTED SECTION.',
    '    DATA prot TYPE i.',
    '  PRIVATE SECTION.',
    '    DATA priv TYPE i.',
    'ENDCLASS.',
    'CLASS lsub DEFINITION INHERITING FROM lcl.',
    '  PUBLIC SECTION.',
    '    METHODS m.',
    'ENDCLASS.',
    'CLASS lfriend DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS m.',
    'ENDCLASS.',
    'CLASS lsub IMPLEMENTATION.',
    '  METHOD m.',
    '@s@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'CLASS lfriend IMPLEMENTATION.',
    '  METHOD m.',
    '@f@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'DATA lo TYPE REF TO lcl.',
    'START-OF-SELECTION.',
    '  lo->',
  ].join('\n');

  it('offers public members outside, protected ones in subclasses, all to friends', () => {
    const outside = put(classes, '', '@s@');
    const { state } = at(`${outside}§`);
    const result = abapCompletion(
      new CompletionContext(state, state.doc.length, true),
    ) as CompletionResult | null;
    assert.deepEqual(
      result?.options.map((o) => o.label),
      ['pub'],
    );
    assert.deepEqual(labels(put(classes, 'me->§', '@s@')), ['m', 'pub', 'prot']);
    const friend = put(classes, 'DATA o TYPE REF TO lcl.\n o->§', '@f@');
    assert.deepEqual(labels(friend), ['pub', 'prot', 'priv']);
  });

  it('lets a selector reach only the members completion offers there', () => {
    assert.equal(declared(put(classes, '', '@s@').replace(/lo->$/u, 'WRITE lo->priv§.')), null);
    assert.equal(declared(put(classes, 'WRITE me->priv§.', '@s@')), null);
    assert.equal(declared(put(classes, 'WRITE me->prot§.', '@s@')), '5: prot TYPE i.');
    const friend = 'DATA o TYPE REF TO lcl.\n WRITE o->priv§.';
    assert.equal(declared(put(classes, friend, '@f@')), '7: priv TYPE i.');
    // A static method reaches its class's instance members through a reference.
    const own = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    CLASS-METHODS st.',
      '  PRIVATE SECTION.',
      '    DATA secret TYPE i.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD st.',
      '    DATA(o) = NEW lcl( ).',
      '    WRITE o->secret§.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(own), '5: secret TYPE i.');
  });

  it('names the parameters of a method only where the method may be called', () => {
    const hidden = classes.replace('DATA priv TYPE i.', 'METHODS hide IMPORTING val TYPE i.');
    const call = 'DATA o TYPE REF TO lcl.\n o->hide( val§ = 1 ).';
    assert.equal(declared(put(hidden, '', '@s@').replace(/lo->$/u, 'lo->hide( val§ = 1 ).')), null);
    assert.equal(declared(put(hidden, call, '@s@')), null);
    assert.equal(declared(put(hidden, call, '@f@')), '7: val TYPE i.');
  });
});

describe('members by their name alone', () => {
  it('hide no global name where the place does not see them', () => {
    const source = [
      'DATA qty TYPE i.',
      'CLASS base DEFINITION.',
      '  PRIVATE SECTION.',
      '    DATA qty TYPE i.',
      'ENDCLASS.',
      'CLASS sub DEFINITION INHERITING FROM base.',
      '  PUBLIC SECTION.',
      '    METHODS m.',
      'ENDCLASS.',
      'CLASS sub IMPLEMENTATION.',
      '  METHOD m.',
      '    WRITE qty.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(mark(source, 'qty', 2)), '1: qty TYPE i.');
  });

  it('are only static ones in a static method, which has no me', () => {
    const source = [
      'DATA mv_qty TYPE i.',
      'CLASS c DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA mv_qty TYPE i.',
      '    DATA mv_own TYPE i.',
      '    CLASS-DATA gv_all TYPE i.',
      '    CLASS-METHODS s.',
      'ENDCLASS.',
      'CLASS c IMPLEMENTATION.',
      '  METHOD s.',
      '    @@',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(put(source, 'WRITE mv_qty§.')), '1: mv_qty TYPE i.');
    const offered = names(put(source, '§'));
    assert.ok(offered.includes('gv_all') && !offered.includes('mv_own'), offered.join());
    assert.equal(labels(put(source, 'me->§')), null);
    assert.equal(declared(put(source, 'me->mv_own§ = 1.')), null);
  });

  it('declare no global name: a global declaration of the same name wins, in either order', () => {
    const definition = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      '    CLASS-METHODS st.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '  ENDMETHOD.',
      '  METHOD st.',
      '    @s@',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ];
    const use = ['START-OF-SELECTION.', '  WRITE run§.'];
    const after = [...definition, 'DATA run TYPE i.', ...use].join('\n');
    assert.equal(declared(after), '13: run TYPE i.');
    assert.deepEqual(marks(after), ['13:5', '15:8']);
    const before = ['DATA run TYPE i.', ...definition, ...use].join('\n');
    assert.equal(declared(before), '1: run TYPE i.');
    assert.deepEqual(marks(before), ['1:5', '15:8']);
    // Completion still offers a method name outside its class, once.
    const offered = names(put([...definition, 'START-OF-SELECTION.', '  §'].join('\n'), ''));
    assert.deepEqual(
      offered.filter((label) => label === 'run'),
      ['run'],
    );
  });

  it('leave an instance method a static method does not see to the global names', () => {
    const source = [
      '@g@',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      '    CLASS-METHODS st.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD st.',
      '    WRITE run§.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(put(source, '')), null);
    assert.ok(!names(put(source.replace('WRITE run§', '§'), '')).includes('run'));
    const global = put(source, 'DATA run TYPE i.', '@g@');
    assert.equal(declared(global), '1: run TYPE i.');
    assert.ok(names(global.replace('WRITE run§', '§')).includes('run'));
  });

  it('are called by a bare call that a variable of their name does not hide', () => {
    const source = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA run TYPE c LENGTH 4.',
      '    run = 2.',
      '    run( ).',
      '    CALL METHOD run.',
      '    WRITE run(2).',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    // From either, first: what one resolves to is remembered while the other is read.
    assert.deepEqual(marks(mark(source, 'run', 3)), ['7:9', '8:4', '11:10']);
    assert.deepEqual(marks(mark(source, 'run', 4)), ['3:12', '6:9', '9:4', '10:16']);
    assert.equal(declared(mark(source, 'run', 4)), '3: run.');
    assert.equal(declared(mark(source, 'run', 5)), '3: run.');
    assert.equal(declared(mark(source, 'run', 6)), '7: run TYPE c LENGTH 4.');
  });

  it('are seen in their class’s definition from the end of their item on', () => {
    const source = [
      'DATA: BEGIN OF foo, x TYPE i, END OF foo.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA foo LIKE foo.',
      '    DATA bar LIKE foo.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    WRITE: foo-x, bar-x.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    // Its own typing reads the global foo, as abaplint does; the next item and the
    // implementation read the attribute.
    assert.equal(declared(mark(source, 'foo', 3)), '1: foo, x TYPE i, END OF foo.');
    assert.equal(declared(mark(source, 'foo', 4)), '4: foo LIKE foo.');
    assert.deepEqual(marks(mark(source, 'foo', 2)), ['4:9', '5:18', '10:11']);
    assert.match(declared(mark(source, 'bar-x')) ?? '', /^1: x TYPE i/u);
    assert.deepEqual(labels(mark(source, 'foo-').replace('§x', '§')), ['x']);
  });

  it('are called by each target of a chained CALL METHOD, not by a dynamic one', () => {
    const source = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA run TYPE string.',
      '    CALL METHOD: run, me->run.',
      '    CALL METHOD (run).',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(mark(source, 'run', 3)), '3: run.');
    assert.equal(declared(mark(source, 'run', 4)), '3: run.');
    assert.deepEqual(marks(mark(source, 'run', 3)), ['3:12', '6:9', '8:17', '8:26']);
    assert.equal(declared(mark(source, 'run', 5)), '7: run TYPE string.');
  });

  it('leave me and super out of the words a static method offers, not an instance one', () => {
    for (const [keyword, selves] of [
      ['CLASS-METHODS', []],
      ['METHODS', ['me', 'super']],
    ] as const) {
      const source = [
        'CLASS c DEFINITION.',
        `  ${keyword} m.`,
        'ENDCLASS.',
        'CLASS c IMPLEMENTATION.',
      ];
      source.push('  METHOD m.', '    §', '  ENDMETHOD.', 'ENDCLASS.');
      const offered = labels(source.join('\n')) ?? [];
      assert.deepEqual(
        offered.filter((label) => label === 'me' || label === 'super'),
        selves,
      );
    }
  });
});

describe('members by selector', () => {
  const source = [
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    TYPES ty TYPE i.',
    '    CONSTANTS co TYPE i VALUE 1.',
    '    DATA attr TYPE i.',
    '    EVENTS changed.',
    '    CLASS-EVENTS cleared.',
    '    METHODS m.',
    'ENDCLASS.',
    'DATA lo TYPE REF TO lcl.',
    'START-OF-SELECTION.',
    '  @@',
  ].join('\n');

  it('offers no event after a selector, and a type only after =>', () => {
    assert.deepEqual(labels(put(source, 'lo->§')), ['co', 'attr', 'm']);
    assert.deepEqual(labels(put(source, 'lcl=>§')), ['ty', 'co']);
  });
});

describe('chains through calls', () => {
  const source = [
    'TYPES: BEGIN OF ty, comp TYPE i, END OF ty.',
    'INTERFACE lif.',
    '  METHODS run RETURNING VALUE(rs) TYPE ty.',
    'ENDINTERFACE.',
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    INTERFACES lif.',
    '    CLASS-METHODS create RETURNING VALUE(ro) TYPE REF TO lcl.',
    '    METHODS get RETURNING VALUE(rs) TYPE ty.',
    '    METHODS next RETURNING VALUE(ro) TYPE REF TO lcl.',
    'ENDCLASS.',
    'CLASS lcl IMPLEMENTATION.',
    '  METHOD get.',
    '@m@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'DATA lo TYPE REF TO lcl.',
    'START-OF-SELECTION.',
    '  @@',
  ].join('\n');
  const members = ['create', 'get', 'next', 'lif~run'];

  it('complete the members and components of what a call returns', () => {
    assert.deepEqual(labels(put(source, 'lcl=>create( )->§')), members);
    assert.deepEqual(labels(put(source, "lcl=>create( )->next( )->get( 'x->' )-§")), ['comp']);
    assert.deepEqual(labels(put(source, 'lo->get( )-§')), ['comp']);
    assert.deepEqual(labels(put(source, 'me->next( )->§', '@m@')), members);
    assert.deepEqual(labels(put(source, 'NEW lcl( )->§')), members);
    assert.deepEqual(labels(put(source, 'CAST lif( lo )->§')), ['run']);
    assert.deepEqual(labels(put(source, 'lo->lif~run( )-§')), ['comp']);
    // An object has no components.
    assert.equal(labels(put(source, 'lo->next( )-§')), null);
    assert.deepEqual(labels(put(source, 'DATA(x) = NEW lcl( )->next( )->get( ).\n  x-§')), [
      'comp',
    ]);
  });

  it('resolve the names after a call: declaration, hover and occurrences', () => {
    assert.equal(
      declared(put(source, 'lcl=>create( )->next( )->get§( ).')),
      '9: get RETURNING VALUE(rs) TYPE ty.',
    );
    assert.equal(declared(put(source, 'x = lo->get( )-comp§.')), '1: comp TYPE i, END OF ty.');
    assert.equal(
      declared(put(source, 'NEW lcl( )->next§( ).')),
      '10: next RETURNING VALUE(ro) TYPE REF TO lcl.',
    );
    const { state, pos } = at(put(source, 'x = lcl=>create( )->ge§t( ).'));
    assert.equal(declarationHover(state, pos)?.text, 'METHODS get RETURNING VALUE(rs) TYPE ty.');
    assert.deepEqual(marks(put(source, 'x = lcl=>create( )->get§( ).')), ['9:12', '13:9', '19:22']);
  });

  it('name a method, not a variable of the call’s name', () => {
    assert.equal(declared('DATA run TYPE i.\nrun§( ).'), null);
    assert.deepEqual(marks('DATA run TYPE i.\nrun§( ).\nrun = 1.'), ['2:0']);
  });

  it('start with a constructor of a class’s own type', () => {
    const types = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    TYPES: BEGIN OF ts, comp TYPE i, END OF ts, tt TYPE TABLE OF ts WITH EMPTY KEY.',
      'ENDCLASS.',
      '@@',
    ].join('\n');
    for (const use of [
      'x = VALUE lcl=>ts( )-§',
      'x = NEW lcl=>ts( )->§',
      'DATA(ls) = VALUE lcl=>ts( ).\nls-§',
      'DATA(lr) = NEW lcl=>ts( ).\nlr->§',
      'LOOP AT VALUE lcl=>tt( ( comp = 1 ) ) INTO DATA(ls).\nls-§',
    ])
      assert.deepEqual(options(put(types, use)), ['comp:property'], use);
  });

  it('read the addition EXACT of MOVE as no constructor', () => {
    const moved = 'DATA: BEGIN OF ls, comp TYPE i, END OF ls.\nMOVE EXACT ls-comp§ TO x.';
    assert.equal(declared(moved), '1: comp TYPE i, END OF ls.');
  });

  it('follow inline declarations that build on each other, however many', () => {
    const steps = Array.from({ length: 60 }, (_, i) => `DATA(x${i + 1}) = x${i}->next( ).`);
    const chained = ['DATA(x0) = NEW lcl( ).', ...steps, 'x60->§'].join('\n');
    assert.deepEqual(labels(put(source, chained)), members);
    assert.deepEqual(labels(put(source, `lo${'->next( )'.repeat(500)}->§`)), members);
  });
});

describe('arguments of calls without parentheses', () => {
  const source = [
    'CLASS lcx DEFINITION INHERITING FROM cx_static_check.',
    '  PUBLIC SECTION.',
    '    METHODS constructor IMPORTING textid TYPE i.',
    'ENDCLASS.',
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS constructor IMPORTING iv_c TYPE i.',
    '    METHODS m IMPORTING iv_m TYPE i EXPORTING ev_m TYPE i.',
    'ENDCLASS.',
    'CLASS lcl IMPLEMENTATION.',
    '  METHOD m.',
    '    @m@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'DATA lo TYPE REF TO lcl.',
    'DATA iv_m TYPE i.',
    'START-OF-SELECTION.',
    '  @@',
  ].join('\n');

  it('are the called method’s parameters', () => {
    const call = 'CALL METHOD lo->m EXPORTING iv_m = 1 IMPORTING ev_m = x.';
    assert.equal(
      declared(put(source, mark(call, 'iv_m'))),
      '8: iv_m TYPE i EXPORTING ev_m TYPE i.',
    );
    assert.equal(declared(put(source, mark(call, 'ev_m'))), '8: ev_m TYPE i.');
    const own = put(source, 'CALL METHOD m( iv_m§ = 1 ).', '@m@');
    assert.equal(declared(own), '8: iv_m TYPE i EXPORTING ev_m TYPE i.');
    assert.deepEqual(marks(put(source, mark(call, 'iv_m'))), ['8:24', '18:30']);
  });

  it('are the constructor’s parameters in CREATE OBJECT and RAISE EXCEPTION', () => {
    const constructor = '7: iv_c TYPE i.';
    assert.equal(declared(put(source, 'CREATE OBJECT lo EXPORTING iv_c§ = 1.')), constructor);
    const typed = 'CREATE OBJECT lo TYPE lcl EXPORTING iv_c§ = 1.';
    assert.equal(declared(put(source, typed)), constructor);
    const raise = 'RAISE EXCEPTION TYPE lcx EXPORTING textid§ = 1.';
    assert.equal(declared(put(source, raise)), '3: textid TYPE i.');
  });

  it('are the parameters of each target of a chained CALL METHOD', () => {
    const chained = 'CALL METHOD: lo->m EXPORTING iv_m = 1, lo->m EXPORTING iv_m = 2.';
    const parameter = '8: iv_m TYPE i EXPORTING ev_m TYPE i.';
    assert.equal(declared(put(source, mark(chained, 'iv_m'))), parameter);
    assert.equal(declared(put(source, mark(chained, 'iv_m', 1))), parameter);
  });

  it('leave PERFORM ... USING, which passes by position, to the names passed', () => {
    assert.equal(declared(put(source, 'PERFORM f USING iv_m§.')), '16: iv_m TYPE i.');
  });
});

describe('arguments of RAISE EVENT', () => {
  const source = [
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    EVENTS changed EXPORTING VALUE(ev_new) TYPE i.',
    '    CLASS-EVENTS cleared EXPORTING VALUE(ev_by) TYPE string.',
    '    METHODS m.',
    'ENDCLASS.',
    'CLASS lsub DEFINITION INHERITING FROM lcl.',
    '  PUBLIC SECTION.',
    '    METHODS n.',
    'ENDCLASS.',
    'CLASS lcl IMPLEMENTATION.',
    '  METHOD m.',
    '    @m@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'CLASS lsub IMPLEMENTATION.',
    '  METHOD n.',
    '    @n@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'DATA ev_new TYPE i.',
  ].join('\n');

  it('are the parameters of the event raised, also an inherited or static one', () => {
    const raise = 'RAISE EVENT changed EXPORTING ev_new§ = 1.';
    assert.equal(declared(put(source, raise, '@m@')), '3: ev_new) TYPE i.');
    assert.equal(declared(put(source, raise, '@n@')), '3: ev_new) TYPE i.');
    const cleared = 'RAISE EVENT cleared EXPORTING ev_by§ = `x`.';
    assert.equal(declared(put(source, cleared, '@m@')), '4: ev_by) TYPE string.');
    assert.deepEqual(marks(put(source, raise, '@m@')), ['3:35', '13:34']);
  });
});

describe('composed interfaces', () => {
  it('are read once per completion, however many interfaces include them', () => {
    // A diamond on each level: lifN includes lif(N-1) and lif(N-2).
    const levels = 24;
    const lines = ['INTERFACE lif0.', '  METHODS m0.', 'ENDINTERFACE.', 'INTERFACE lif1.'];
    lines.push('  INTERFACES lif0.', 'ENDINTERFACE.');
    for (let n = 2; n <= levels; n++)
      lines.push(`INTERFACE lif${n}.`, `  INTERFACES: lif${n - 1}, lif${n - 2}.`, 'ENDINTERFACE.');
    lines.push(`DATA obj TYPE REF TO lif${levels}.`, 'START-OF-SELECTION.', '  obj->');
    const { state } = at(`${lines.join('\n')}§`);
    const place = placeAt(syntaxTree(state), state.doc.length, state.doc);
    // Count the lookups of the interface every level includes.
    let reads = 0;
    const { global } = place;
    const classes = new Map(global.declared.class);
    classes.get = (key) => {
      if (key === 'lif0') reads++;
      return Map.prototype.get.call(classes, key);
    };
    const counting = { ...global, declared: { ...global.declared, class: classes } };
    const counted = { ...place, global: counting };
    const members = membersAfter(counted, ['obj', '->'])?.map((o) => o.label);
    assert.ok(members?.includes('lif0~m0'), members?.join());
    assert.ok(reads > 0 && reads <= 3, `${reads}`);
  });
});

describe('interfaces in a protected or private section', () => {
  const source = [
    'INTERFACE lif.',
    '  METHODS run.',
    'ENDINTERFACE.',
    'INTERFACE lpriv.',
    '  METHODS hide.',
    'ENDINTERFACE.',
    'CLASS lcl DEFINITION FRIENDS lfriend.',
    '  PUBLIC SECTION.',
    '    METHODS pub.',
    '  PROTECTED SECTION.',
    '    INTERFACES lif.',
    '  PRIVATE SECTION.',
    '    INTERFACES lpriv.',
    'ENDCLASS.',
    'CLASS lsub DEFINITION INHERITING FROM lcl.',
    '  PUBLIC SECTION.',
    '    METHODS m.',
    'ENDCLASS.',
    'CLASS lfriend DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS m.',
    'ENDCLASS.',
    'CLASS lsub IMPLEMENTATION.',
    '  METHOD m.',
    '@s@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'CLASS lfriend IMPLEMENTATION.',
    '  METHOD m.',
    '@f@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'DATA lo TYPE REF TO lcl.',
    'START-OF-SELECTION.',
    '@@',
  ].join('\n');

  it('give their members that section’s visibility', () => {
    assert.deepEqual(labels(put(source, 'lo->§')), ['pub']);
    assert.deepEqual(labels(put(source, 'me->§', '@s@')), ['m', 'pub', 'lif~run']);
    const friend = put(source, 'DATA o TYPE REF TO lcl.\n o->§', '@f@');
    assert.deepEqual(labels(friend), ['pub', 'lif~run', 'lpriv~hide']);
  });

  it('are reached through a reference only where its class implements them and they are seen', () => {
    assert.equal(declared(put(source, 'lo->lif~run§( ).')), null);
    assert.equal(labels(put(source, 'lo->lpriv~§')), null);
    assert.equal(declared(put(source, 'me->lif~run§( ).', '@s@')), '2: run.');
    const friend = put(source, 'DATA o TYPE REF TO lcl.\n o->lpriv~hide§( ).', '@f@');
    assert.equal(declared(friend), '5: hide.');
    // An interface lcl does not implement, nor an interface reference its own.
    const other = source.replace('lfriend DEFINITION.', 'lfriend DEFINITION.\n  INTERFACES lif.');
    assert.equal(declared(put(other, 'DATA o TYPE REF TO lfriend.\n o->lpriv~hide§( ).')), null);
    assert.equal(declared(put(source, 'DATA i TYPE REF TO lif.\n i->lif~run§( ).')), null);
    // Nor in a class that implements none, which sees all it declares.
    assert.equal(declared(put(source, 'me->lif~run§( ).', '@f@')), null);
  });

  it('name a component interface’s members by that interface', () => {
    const composed = [
      'INTERFACE lif_a.',
      '  METHODS run.',
      'ENDINTERFACE.',
      'INTERFACE lif_b.',
      '  INTERFACES lif_a.',
      '  METHODS go.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif_b.',
      'ENDCLASS.',
      'DATA lo TYPE REF TO lcl.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.deepEqual(labels(put(composed, 'lo->§')), ['lif_b~go', 'lif_a~run']);
    assert.equal(declared(put(composed, 'lo->lif_a~run§( ).')), '2: run.');
  });

  it('are offered as far as what stands before the interface reaches them', () => {
    const lif = [
      'INTERFACE lif_a.',
      '  TYPES ty TYPE i.',
      '  EVENTS changed.',
      '  DATA attr TYPE i.',
      '  CONSTANTS max TYPE i VALUE 9.',
      'ENDINTERFACE.',
      'INTERFACE lif.',
      '  INTERFACES lif_a.',
      '  TYPES ty TYPE i.',
      '  EVENTS changed.',
      '  DATA attr TYPE i.',
      '  CONSTANTS max TYPE i VALUE 9.',
      'ENDINTERFACE.',
    ].join('\n');
    const offered = (code: string) =>
      options(`${lif}\n${inMethod('INTERFACES lif.', `${code}§`).join('\n')}`);
    // The interface's name alone, as in the class that implements it; `lif~lif_a~ty` names nothing.
    const all = ['ty:type', 'changed:event', 'attr:property', 'max:constant'];
    for (const code of ['DATA x TYPE lif~', 'RAISE EVENT lif~', 'x = lif~'])
      assert.deepEqual(offered(code), all, code);
    assert.deepEqual(offered('x = me->lif~'), ['attr:property', 'max:constant']);
    assert.deepEqual(offered('DATA x TYPE lcl=>lif~'), ['ty:type', 'max:constant']);
    const statics = ['ty:type', 'max:constant', 'lif_a~ty:type', 'lif_a~max:constant'];
    assert.deepEqual(offered('DATA x TYPE lif=>'), statics);
  });
});

describe('aliases', () => {
  const source = [
    'TYPES: BEGIN OF ty, comp TYPE i, END OF ty.',
    'INTERFACE lif.',
    '  METHODS run IMPORTING iv TYPE i RETURNING VALUE(rs) TYPE ty.',
    '  CLASS-METHODS make.',
    '  CONSTANTS c_max TYPE i VALUE 9.',
    '  METHODS hidden.',
    'ENDINTERFACE.',
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    INTERFACES lif.',
    '    ALIASES go FOR lif~run.',
    '    ALIASES mk FOR lif~make.',
    '    ALIASES max FOR lif~c_max.',
    '  PRIVATE SECTION.',
    '    ALIASES hid FOR lif~hidden.',
    'ENDCLASS.',
    'CLASS lcl IMPLEMENTATION.',
    '  METHOD go.',
    '    WRITE iv.',
    '    @m@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'DATA lo TYPE REF TO lcl.',
    'START-OF-SELECTION.',
    '  @@',
  ].join('\n');

  it('are members of the class with the kind of what they stand for and their own section', () => {
    assert.deepEqual(options(put(source, 'lcl=>§')), [
      'mk:method',
      'max:constant',
      'lif~make:method',
      'lif~c_max:constant',
    ]);
    assert.ok(!labels(put(source, 'lo->§'))?.includes('hid'));
    assert.ok(labels(put(source, 'me->§', '@m@'))?.includes('hid'));
  });

  it('are names of their own that call, type and pass parameters as what they stand for', () => {
    assert.equal(declared(put(source, 'lo->go§( iv = 1 ).')), '11: go FOR lif~run.');
    const parameter = '3: iv TYPE i RETURNING VALUE(rs) TYPE ty.';
    assert.equal(declared(put(source, 'lo->go( iv§ = 1 ).')), parameter);
    assert.equal(declared(put(source, 'x = lo->go( 1 )-comp§.')), '1: comp TYPE i, END OF ty.');
    assert.deepEqual(labels(put(source, 'lo->go( 1 )-§')), ['comp']);
    // `METHOD go` implements lif~run: its parameters are lif~run's.
    assert.deepEqual(marks(put(source, 'lo->go( iv§ = 1 ).')), ['3:24', '19:10', '25:10']);
    assert.deepEqual(marks(put(source, 'lo->go§( iv = 1 ).')), ['11:12', '18:9', '25:6']);
  });
});

describe('goToAbapDeclaration', () => {
  it('selects the local declaration and scrolls it into view', () => {
    const { state, pos } = at(
      'DATA x TYPE i.\nFORM f.\n  DATA x TYPE string.\n  WRITE X§.\nENDFORM.',
    );
    const start = state.update({ selection: { anchor: pos } }).state;
    const target = state.doc.toString().indexOf('x TYPE string');
    let selected = start.selection.main;
    assert.ok(
      goToAbapDeclaration({
        state: start,
        dispatch(tr) {
          assert.ok(tr.scrollIntoView);
          assert.equal(tr.docChanged, false);
          selected = tr.state.selection.main;
        },
      }),
    );
    assert.deepEqual([selected.from, selected.to], [target, target + 1]);
  });

  it('leaves declarations, unknown names and keywords alone', () => {
    for (const source of ['DATA x§ TYPE i.', 'WRITE unknown§.', 'WR§ITE x.']) {
      const { state, pos } = at(source);
      assert.equal(
        goToAbapDeclaration({
          state: state.update({ selection: { anchor: pos } }).state,
          dispatch() {
            assert.fail('unexpected navigation');
          },
        }),
        false,
      );
    }
  });
});

describe('class implementation header resolution', () => {
  it('links CLASS IMPLEMENTATION to CLASS DEFINITION in either order', () => {
    const defFirst = [
      'CLASS lcl DEFINITION.',
      'ENDCLASS.',
      'CLASS lcl§ IMPLEMENTATION.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(defFirst), '1: lcl DEFINITION.');
    const defAt = at(defFirst);
    assert.equal(declarationHover(defAt.state, defAt.pos)?.text, 'CLASS lcl DEFINITION.');
    assert.deepEqual(marks(defFirst), ['1:6', '3:6']);

    const implFirst = [
      'CLASS lcl§ IMPLEMENTATION.',
      'ENDCLASS.',
      'CLASS lcl DEFINITION.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(implFirst), '3: lcl DEFINITION.');
    const implAt = at(implFirst);
    assert.equal(declarationHover(implAt.state, implAt.pos)?.text, 'CLASS lcl DEFINITION.');
    assert.deepEqual(marks(implFirst), ['1:6', '3:6']);
  });
});

describe('redefined methods', () => {
  const source = [
    'CLASS lcl_item DEFINITION.',
    '  PUBLIC SECTION.',
    '    DATA mv_val TYPE i.',
    'ENDCLASS.',
    'CLASS lcl_base DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS get RETURNING VALUE(ro) TYPE REF TO lcl_item.',
    'ENDCLASS.',
    'CLASS lcl_sub DEFINITION INHERITING FROM lcl_base.',
    '  PUBLIC SECTION.',
    '    METHODS get REDEFINITION.',
    '    METHODS run.',
    'ENDCLASS.',
    'CLASS lcl_sub IMPLEMENTATION.',
    '  METHOD run.',
    '    @in@',
    '  ENDMETHOD.',
    'ENDCLASS.',
    'DATA lo_sub TYPE REF TO lcl_sub.',
    'START-OF-SELECTION.',
    '  @out@',
  ].join('\n');

  it('inherit their RETURNING parameter typing for chained calls, completion and inline DATA', () => {
    assert.equal(
      declared(put(source, 'WRITE lo_sub->get( )->mv_val§.', '@out@')),
      '3: mv_val TYPE i.',
    );
    assert.deepEqual(labels(put(source, 'lo_sub->get( )->§', '@out@')), ['mv_val']);
    assert.equal(
      declared(put(source, 'DATA(x) = lo_sub->get( ).\n  WRITE x->mv_val§.', '@out@')),
      '3: mv_val TYPE i.',
    );
    assert.deepEqual(labels(put(source, 'DATA(x) = lo_sub->get( ).\n  x->§', '@out@')), ['mv_val']);
    assert.equal(declared(put(source, 'WRITE get( )->mv_val§.', '@in@')), '3: mv_val TYPE i.');
  });
});

describe('FORM parameters and METHOD headers', () => {
  it('does not register qualified type RHS as FORM local parameters', () => {
    const source = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    TYPES ty_a TYPE i.',
      'ENDCLASS.',
      'TYPES: BEGIN OF ty_s,',
      '  comp TYPE i,',
      'END OF ty_s.',
      'FORM f USING iv_a TYPE lcl=>ty_a iv_b TYPE ty_s-comp.',
      '  §',
      'ENDFORM.',
    ].join('\n');
    const offered = names(source);
    assert.ok(offered.includes('iv_a'));
    assert.ok(offered.includes('iv_b'));
    assert.ok(!offered.includes('ty_a'));
    assert.ok(!offered.includes('comp'));
    const clean = source.replace('§', '');
    assert.equal(declared(clean.replace('lcl=>ty_a ', 'lcl=>ty_a§ ')), '3: ty_a TYPE i.');
    assert.equal(declared(clean.replace('-comp.', '-comp§.')), '6: comp TYPE i,');
  });

  it('skips multi-column table key fields in FORM parameters', () => {
    const source = [
      'TYPES: BEGIN OF ty_s,',
      '  c1 TYPE i,',
      '  c2 TYPE i,',
      'END OF ty_s.',
      'FORM f USING it_t TYPE STANDARD TABLE OF ty_s WITH NON-UNIQUE KEY c1 c2 iv_x TYPE i',
      '       CHANGING cv_y TYPE i.',
      '  §',
      'ENDFORM.',
    ].join('\n');
    const offered = names(source);
    assert.ok(offered.includes('it_t'));
    assert.ok(offered.includes('iv_x'));
    assert.ok(offered.includes('cv_y'));
    assert.ok(!offered.includes('c1'));
    assert.ok(!offered.includes('c2'));
  });

  it('does not record interface prefix as a method member on METHODS lif~m REDEFINITION', () => {
    const source = [
      'INTERFACE lif_a.',
      '  METHODS run.',
      'ENDINTERFACE.',
      'CLASS lcl_base DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif_a.',
      'ENDCLASS.',
      'CLASS lcl_sub DEFINITION INHERITING FROM lcl_base.',
      '  PUBLIC SECTION.',
      '    METHODS lif_a~run REDEFINITION.',
      '    METHODS own.',
      'ENDCLASS.',
      'DATA lo TYPE REF TO lcl_sub.',
      'START-OF-SELECTION.',
      '  lo->§',
    ].join('\n');
    assert.deepEqual(options(source), ['own:method', 'lif_a~run:method']);
    const plain = names(source.replace('lo->§', '§').replace('INTERFACE lif_a.', 'INTERFACE lif.'));
    assert.ok(plain.includes('own') && !plain.includes('lif_a~run') && !plain.includes('lif_a'));
  });

  it('resolves METHOD m. to the method declaration even when m has a parameter named m', () => {
    const source = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS m IMPORTING m TYPE i.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD m§.',
      '    WRITE m.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(source), '3: m IMPORTING m TYPE i.');
    assert.deepEqual(marks(source), ['3:12', '6:9']);
    const bodyParam = source.replace('m§.', 'm.').replace('WRITE m.', 'WRITE m§.');
    assert.equal(declared(bodyParam), '3: m TYPE i.');
    assert.deepEqual(marks(bodyParam), ['3:24', '7:10']);
  });

  it('only enters event-handler mode on FOR EVENT, not a method named event', () => {
    const source = [
      'TYPES ty_x TYPE i.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS event IMPORTING iv_x TYPE ty_x§.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD event.',
      '    @body@',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(source), '1: ty_x TYPE i.');
    const body = put(source.replace('§', ''), '§', '@body@');
    assert.ok(names(body).includes('iv_x'));
    assert.ok(names(body).includes('ty_x'));
    assert.equal(
      declared(put(source.replace('§', ''), 'WRITE ty_x§.', '@body@')),
      '1: ty_x TYPE i.',
    );
  });
});

describe('SQL operand resolution', () => {
  it('distinguishes database columns from identically named program operands', () => {
    const prefix = 'DATA qty TYPE i.\n';
    for (const [abapOperand, statements] of [
      [
        true,
        [
          'UPDATE mara FROM qty.',
          'INSERT mara FROM qty.',
          'MODIFY mara FROM TABLE qty.',
          'DELETE mara FROM TABLE qty.',
          'OPEN CURSOR qty FOR SELECT matnr FROM mara.',
          'SELECT matnr FROM mara APPENDING TABLE qty.',
          'SELECT matnr FROM mara INTO TABLE qty.',
          'SELECT matnr FROM mara UP TO qty ROWS INTO TABLE rows.',
          'SELECT matnr FROM mara WHERE matnr = qty INTO TABLE rows.',
          'SELECT (qty) FROM mara INTO TABLE rows.',
          'SELECT matnr FROM (qty) INTO TABLE rows.',
          'SELECT matnr FROM mara WHERE (qty) INTO TABLE rows.',
          'SELECT matnr FROM mara INTO TABLE rows WHERE (qty).',
          'SELECT matnr FROM mara INTO TABLE rows WHERE (qty)',
          'SELECT matnr FROM mara WHERE ( matnr = qty ) INTO TABLE rows.',
          'SELECT matnr FROM mara WHERE ( qty IS INITIAL OR matnr = qty ) INTO TABLE rows.',
          'SELECT matnr FROM mara WHERE matnr = @( qty + 1 ) INTO TABLE @rows.',
        ],
      ],
      [
        false,
        [
          'INSERT qty FROM wa.',
          'MODIFY qty FROM TABLE rows.',
          'DELETE qty FROM TABLE rows.',
          'DELETE FROM qty WHERE matnr = id.',
          'UPDATE qty SET matnr = id.',
          'INSERT INTO qty VALUES wa.',
          'OPEN CURSOR cur FOR SELECT qty FROM mara.',
          'SELECT matnr FROM mara GROUP BY qty INTO TABLE rows.',
          'SELECT matnr FROM mara ORDER BY qty INTO TABLE rows.',
          'SELECT matnr FROM mara WHERE qty NOT BETWEEN a AND b INTO TABLE rows.',
          'SELECT matnr FROM mara WHERE qty IS NOT NULL INTO TABLE rows.',
          'SELECT matnr FROM mara WHERE qty NOT IN ranges INTO TABLE rows.',
          'SELECT matnr FROM mara WHERE ( qty ) + 1 = value INTO TABLE rows.',
          'SELECT max( qty ) FROM mara INTO result.',
          'SELECT matnr FROM mara WHERE matnr = qty INTO TABLE @rows.',
        ],
      ],
    ] as const) {
      for (const statement of statements) {
        const doc = prefix + statement;
        const state = parsed(doc);
        const pos = doc.lastIndexOf('qty') + 1;
        assert.equal(syntaxTree(state).resolve(pos).name, 'Identifier', statement);
        const ref = nameAt(state, pos);
        if (abapOperand) {
          assert.ok(ref, statement);
          assert.equal(declarationOf(state, ref)?.from, prefix.indexOf('qty'), statement);
        } else assert.ok(ref === null, statement);
      }
    }
  });
});

describe('expression binder scope', () => {
  it('resolves row, index and LET variables only in their expression scope', () => {
    const doc =
      'DATA idx TYPE i.\nresult = VALUE #( FOR row IN rows INDEX INTO idx LET temp = idx IN ( row + temp + idx ) ).\nWRITE idx.';
    const state = parsed(doc);
    for (const [needle, decl] of [
      ['row +', 'row IN'],
      ['temp +', 'temp ='],
      ['idx )', 'idx LET'],
      ['idx IN', 'idx LET'],
      ['idx.', 'idx TYPE'],
    ] as const) {
      const ref = nameAt(state, doc.indexOf(needle) + 1);
      assert.ok(ref, needle);
      assert.equal(declarationOf(state, ref)?.from, doc.indexOf(decl), needle);
    }
    const offered = options(doc.replace('row +', '§row +'));
    for (const name of ['row', 'temp', 'idx'])
      assert.ok(offered?.includes(`${name}:variable`), name);
  });

  it('offers the innermost binding once and hides later bindings', () => {
    const source =
      'result = VALUE #( FOR row IN rows LET temp = row IN ( VALUE #( FOR row IN other INDEX INTO idx ( § ) ) ) ).';
    const offered = options(source);
    assert.ok(offered);
    for (const entry of ['row:variable', 'temp:variable', 'idx:variable'])
      assert.equal(offered.filter((x) => x === entry).length, 1, entry);
    const before = options('result = VALUE #( FOR row IN rows LET temp = §row IN ( temp ) ).');
    assert.ok(before);
    assert.ok(before.includes('row:variable'));
    assert.ok(!before.includes('temp:variable'));
  });

  it('keeps field-symbol rows distinct from a variable with the same spelling', () => {
    const source = 'DATA line TYPE i.\nresult = VALUE #( FOR <line> IN rows ( <line> + line ) ).';
    const state = parsed(source);
    for (const [use, definition] of [
      ['<line> +', '<line> IN'],
      ['line )', 'line TYPE'],
    ] as const) {
      const ref = nameAt(state, source.indexOf(use) + 2);
      assert.ok(ref);
      assert.equal(declarationOf(state, ref)?.from, source.indexOf(definition));
    }
  });
});

describe('SQL qualifier visibility', () => {
  const prefix = [
    'INTERFACE n. DATA attr TYPE i. ENDINTERFACE.',
    'CLASS lcl DEFINITION. PUBLIC SECTION. INTERFACES n. METHODS m. ENDCLASS.',
    'CLASS lcl IMPLEMENTATION. METHOD m.',
  ].join('\n');
  for (const [kind, query] of [
    [
      'CTE',
      'WITH +cte AS ( SELECT a FROM t1 WHERE col = n~attr ) SELECT a FROM +cte AS n WHERE a = n~attr INTO TABLE lt.',
    ],
    [
      'chained AS:',
      'SELECT SINGLE matnr FROM mara AS: m WHERE matnr = n~attr, n WHERE matnr = n~attr.',
    ],
    [
      'chained FROM:',
      'SELECT SINGLE matnr FROM: mara AS m WHERE matnr = n~attr, makt AS n WHERE matnr = n~attr.',
    ],
    [
      'UNION',
      'SELECT matnr FROM mara AS m WHERE matnr = n~attr UNION SELECT matnr FROM makt AS n WHERE matnr = n~attr INTO TABLE lt.',
    ],
  ]) {
    it(`resolves the interface attribute only outside the SQL alias scope in ${kind}`, () => {
      const doc = `${prefix}\n${query}\nENDMETHOD. ENDCLASS.`;
      const state = parsed(doc);
      const first = nameAt(state, doc.indexOf('~attr') + 2);
      assert.ok(first);
      assert.equal(declarationOf(state, first)?.from, doc.indexOf('attr TYPE'));
      const last = doc.lastIndexOf('~attr') + 2;
      assert.equal(syntaxTree(state).resolve(last).name, 'Identifier');
      assert.ok(nameAt(state, last) === null);
    });
  }
});

describe('inline typing and expressions', () => {
  it('handles VALUE ty_s( )-comp and NEW lcl( )->get( ) + 1 without mistyping', () => {
    const source = [
      'TYPES: BEGIN OF ty_inner,',
      '  leaf TYPE i,',
      'END OF ty_inner.',
      'TYPES: BEGIN OF ty_s,',
      '  num TYPE i,',
      '  inner TYPE ty_inner,',
      'END OF ty_s.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA mv TYPE i.',
      '    METHODS get RETURNING VALUE(rv) TYPE i.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.equal(labels(put(source, 'DATA(x) = VALUE ty_s( )-num.\n  x-§')), null);
    assert.deepEqual(labels(put(source, 'DATA(x) = VALUE ty_s( )-inner.\n  x-§')), ['leaf']);
    assert.equal(labels(put(source, 'DATA(x) = NEW lcl( )->get( ) + 1.\n  x->§')), null);
  });

  it('types LIKE REF TO data objects against the data namespace', () => {
    const source = [
      'CLASS ls DEFINITION. PUBLIC SECTION. DATA wrong TYPE i. ENDCLASS.',
      'DATA: BEGIN OF ls,',
      '  comp TYPE i,',
      'END OF ls.',
      'DATA lr LIKE REF TO ls.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.deepEqual(labels(put(source, 'lr->§')), ['comp']);
    assert.deepEqual(labels(put(source, 'lr->*-§')), ['comp']);
    assert.equal(declared(put(source, 'WRITE lr->comp§.')), '3: comp TYPE i,');
  });

  it('types CATCH lcx INTO DATA(lx) and DATA(ls) = lt_tab[ 1 ]', () => {
    const source = [
      'CLASS lcx DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA mv_msg TYPE string.',
      'ENDCLASS.',
      'TYPES: BEGIN OF ty_row,',
      '  id TYPE i,',
      'END OF ty_row.',
      'DATA lt_tab TYPE TABLE OF ty_row.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.deepEqual(
      labels(put(source, 'TRY.\n  CATCH lcx INTO DATA(lx).\n    lx->§\n  ENDTRY.')),
      ['mv_msg'],
    );
    assert.deepEqual(
      labels(put(source, 'TRY.\n  CATCH BEFORE UNWIND lcx INTO DATA(lx).\n    lx->§\n  ENDTRY.')),
      ['mv_msg'],
    );
    assert.deepEqual(labels(put(source, 'DATA(ls) = lt_tab[ 1 ].\n  ls-§')), ['id']);
    assert.equal(labels(put(source, 'DATA(lv) = lt_tab[ 1 ]-id.\n  lv-§')), null);
  });

  it('resolves constructor parameters in chained CREATE OBJECT: and RAISE EXCEPTION:', () => {
    const source = [
      'CLASS lcl1 DEFINITION. PUBLIC SECTION. METHODS constructor IMPORTING p1 TYPE i. ENDCLASS.',
      'CLASS lcl2 DEFINITION. PUBLIC SECTION. METHODS constructor IMPORTING p2 TYPE i. ENDCLASS.',
      'DATA lo1 TYPE REF TO lcl1.',
      'DATA lo2 TYPE REF TO lcl2.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.equal(
      declared(put(source, 'CREATE OBJECT: lo1 EXPORTING p1 = 1, lo2 EXPORTING p2§ = 2.')),
      '2: p2 TYPE i. ENDCLASS.',
    );
    assert.equal(
      declared(
        put(source, 'RAISE EXCEPTION: TYPE lcl1 EXPORTING p1 = 1, TYPE lcl2 EXPORTING p2§ = 2.'),
      ),
      '2: p2 TYPE i. ENDCLASS.',
    );
  });

  it('resolves table line components inside VALUE tt_s( ( comp = 1 ) )', () => {
    const source = [
      'TYPES: BEGIN OF ty_s,',
      '  comp TYPE i,',
      'END OF ty_s.',
      'TYPES tt_s TYPE STANDARD TABLE OF ty_s WITH EMPTY KEY.',
      'START-OF-SELECTION.',
      '  DATA(lt) = VALUE tt_s( ( comp§ = 1 ) ).',
    ].join('\n');
    assert.equal(declared(source), '2: comp TYPE i,');
  });

  it('resolves component chains in VALUE and ignores FOR/LET variables', () => {
    const source = [
      'TYPES: BEGIN OF ty_sub,',
      '  comp TYPE i,',
      'END OF ty_sub.',
      'TYPES: BEGIN OF ty_s,',
      '  i TYPE i,',
      '  sub TYPE ty_sub,',
      'END OF ty_s.',
      'TYPES tt_s TYPE STANDARD TABLE OF ty_s WITH EMPTY KEY.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    const loop = 'DATA(lt) = VALUE tt_s( FOR i = 1 UNTIL i > 10 ( sub-comp = i ) ).';
    assert.equal(
      declared(put(source, mark(loop, 'i'))),
      '10: i = 1 UNTIL i > 10 ( sub-comp = i ) ).',
    );
    assert.equal(declared(put(source, mark(loop, 'sub'))), '6: sub TYPE ty_sub,');
    assert.equal(declared(put(source, mark(loop, 'comp'))), '2: comp TYPE i,');
    const letExpr = 'DATA(ls) = VALUE ty_s( LET i = 1 IN sub-comp = i ).';
    assert.equal(declared(put(source, mark(letExpr, 'i'))), '10: i = 1 IN sub-comp = i ).');
    assert.equal(declared(put(source, mark(letExpr, 'comp'))), '2: comp TYPE i,');
  });

  it('only infers constructor typing for constructor keywords after =', () => {
    const source = [
      'TYPES: BEGIN OF fn,',
      '  comp TYPE i,',
      'END OF fn.',
      'START-OF-SELECTION.',
      '  @@',
    ].join('\n');
    assert.equal(labels(put(source, 'DATA(x) = NOT fn( ).\n  x-§')), null);
    assert.equal(labels(put(source, 'DATA(x) += VALUE fn( ).\n  x-§')), null);
  });

  it('resolves chained interface aliases through declaredMembers', () => {
    const source = [
      'INTERFACE lif_a.',
      '  CONSTANTS c TYPE i VALUE 1.',
      'ENDINTERFACE.',
      'INTERFACE lif_b.',
      '  INTERFACES lif_a.',
      '  ALIASES c FOR lif_a~c.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif_b.',
      '    ALIASES c FOR lif_b~c.',
      'ENDCLASS.',
      'START-OF-SELECTION.',
      '  lcl=>§',
    ].join('\n');
    assert.deepEqual(options(source), ['c:constant', 'lif_b~c:constant', 'lif_a~c:constant']);
  });

  it('handles cyclic aliases without hanging and skips multi-binding LET variables as components', () => {
    const cyclic = [
      'INTERFACE lif_a.',
      '  INTERFACES lif_a.',
      '  ALIASES m FOR lif_a~m.',
      'ENDINTERFACE.',
      'START-OF-SELECTION.',
      '  DATA lo TYPE REF TO lif_a.',
      '  lo->§',
    ].join('\n');
    assert.deepEqual(options(cyclic), ['m:method']);

    const letSource = [
      'TYPES: BEGIN OF ty_s, x TYPE i, y TYPE i, comp TYPE i, END OF ty_s,',
      '       tt_s TYPE STANDARD TABLE OF ty_s WITH EMPTY KEY.',
      'START-OF-SELECTION.',
      '  DATA(lt) = VALUE tt_s( LET x = 1 y = 2 IN ( comp = y ) ).',
    ].join('\n');
    assert.equal(declared(letSource.replace('y = 2', 'y§ = 2')), '4: y = 2 IN ( comp = y ) ).');
    assert.equal(
      declared(letSource.replace('comp = y', 'comp§ = y')),
      '1: comp TYPE i, END OF ty_s,',
    );
  });

  it('handles diamond structure includes without exponential blowup or stack overflow', () => {
    const lines = ['TYPES: BEGIN OF s0, f TYPE i, END OF s0.'];
    for (let i = 1; i <= 18; i++) {
      lines.push(`TYPES: BEGIN OF s${i}.`);
      lines.push(`  INCLUDE TYPE s${i - 1}.`);
      lines.push(`  INCLUDE TYPE s${i - 1}.`);
      lines.push(`END OF s${i}.`);
    }
    lines.push('DATA ls TYPE s18.', 'ls-§');
    assert.deepEqual(options(lines.join('\n')), ['f:property']);
  });

  it('resolves = expressions inside COND/FILTER and nested COND # inside VALUE', () => {
    const cond = [
      'TYPES ty_i TYPE i.',
      'DATA a TYPE i.',
      'DATA(x) = COND ty_i( WHEN a§ = 1 THEN 2 ELSE 3 ).',
    ].join('\n');
    assert.equal(declared(cond), '2: a TYPE i.');

    const nested = [
      'TYPES: BEGIN OF ty, a TYPE i, comp TYPE i, END OF ty.',
      'DATA a TYPE i.',
      'DATA(ls) = VALUE ty( comp = COND #( WHEN a§ = 1 THEN 2 ELSE 3 ) ).',
    ].join('\n');
    assert.equal(declared(nested), '2: a TYPE i.');
  });

  it('resolves FOR/LET shadowed variables to their expression binder, not outer DATA', () => {
    const source = [
      'DATA foo TYPE i.',
      'DATA(bar) = CONV i( LET foo = 1 IN foo§ ).',
      'WRITE foo.',
    ].join('\n');
    assert.equal(declared(source), '2: foo = 1 IN foo ).');
  });

  it('rejects instance attributes after static selector =>', () => {
    const source = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA attr TYPE i.',
      '    CLASS-DATA stat TYPE i.',
      'ENDCLASS.',
      'WRITE lcl=>attr§.',
    ].join('\n');
    assert.equal(declared(source), null);
    assert.equal(declared(source.replace('lcl=>attr§', 'lcl=>stat§')), '4: stat TYPE i.');
  });

  it('resolves END OF ENUM back to its BEGIN OF ENUM and ignores READ REPORT as table line', () => {
    const enumDoc = ['DATA ty_c TYPE i.', 'TYPES: BEGIN OF ENUM ty_c, a, END OF ENUM ty_c§.'].join(
      '\n',
    );
    assert.equal(declared(enumDoc), '2: ty_c, a, END OF ENUM ty_c.');

    const readReport = [
      'TYPES: BEGIN OF ty_s, comp TYPE i, END OF ty_s.',
      'DATA ls_prog TYPE ty_s.',
      'READ REPORT ls_prog INTO DATA(lt_src).',
      'lt_src-§',
    ].join('\n');
    assert.equal(options(readReport), null);
  });

  it('does not treat LET RHS, SELECT-OPTIONS FOR, or static interface instance members as valid', () => {
    const letRhs = [
      'DATA foo TYPE i.',
      'DATA(bar) = CONV i( LET x = foo§ IN x ).',
      'SELECT-OPTIONS s FOR foo.',
    ].join('\n');
    assert.equal(declared(letRhs), '1: foo TYPE i.');
    assert.equal(
      declared(letRhs.replace('FOR foo.', 'FOR foo§.').replace('foo§', 'foo')),
      '1: foo TYPE i.',
    );

    const staticIntf = [
      'INTERFACE lif.',
      '  DATA mv TYPE i.',
      '  CLASS-DATA ms TYPE i.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif.',
      'ENDCLASS.',
      'WRITE lcl=>lif~mv§.',
    ].join('\n');
    assert.equal(declared(staticIntf), null);
    assert.deepEqual(options(staticIntf.replace('WRITE lcl=>lif~mv§.', 'lcl=>lif~§')), [
      'ms:property',
    ]);

    const condAnd = [
      'TYPES: BEGIN OF ty_s, a TYPE i, b TYPE i, comp TYPE i, END OF ty_s.',
      'TYPES tt_s TYPE STANDARD TABLE OF ty_s WITH EMPTY KEY.',
      'DATA b TYPE i.',
      'DATA(lt) = VALUE tt_s( FOR wa IN it WHERE ( a = 1 ) AND ( b§ = 2 ) ( comp = 1 ) ).',
    ].join('\n');
    assert.equal(declared(condAnd), '3: b TYPE i.');
  });

  it('bounds deep alias diamonds, recursive INCLUDE paths, and long interface chains', () => {
    // Depth-26 alias diamond (two aliases per level).
    const aliasLines = [
      'INTERFACE lif0.',
      '  CONSTANTS: ca TYPE i VALUE 1, cb TYPE i VALUE 2.',
      'ENDINTERFACE.',
    ];
    for (let i = 1; i <= 26; i++) {
      aliasLines.push(
        `INTERFACE lif${i}.`,
        `  INTERFACES lif${i - 1}.`,
        `  ALIASES ca FOR lif${i - 1}~ca.`,
        `  ALIASES cb FOR lif${i - 1}~cb.`,
        'ENDINTERFACE.',
      );
    }
    aliasLines.push('WRITE lif26=>ca§.');
    const t0 = performance.now();
    assert.equal(declared(aliasLines.join('\n')), '131: ca FOR lif25~ca.');
    assert.ok(performance.now() - t0 < 500, 'alias diamond stayed fast');

    // Self-referencing multi-way INCLUDE TYPE ty_s-xN.
    const selfInc = [
      'TYPES BEGIN OF ty_s.',
      '  INCLUDE TYPE ty_s-x0.',
      '  INCLUDE TYPE ty_s-x1.',
      '  INCLUDE TYPE ty_s-x2.',
      '  INCLUDE TYPE ty_s-x3.',
      '  TYPES leaf TYPE i.',
      'TYPES END OF ty_s.',
      'DATA ls TYPE ty_s.',
      'ls-§',
    ].join('\n');
    const t1 = performance.now();
    assert.deepEqual(options(selfInc), ['leaf:property']);
    assert.ok(performance.now() - t1 < 500, 'recursive include paths stayed fast');

    // 400-interface chain completion (linear, not quadratic).
    const intfLines = ['INTERFACE lif0.', '  METHODS m0.', 'ENDINTERFACE.'];
    for (let i = 1; i <= 400; i++) {
      intfLines.push(
        `INTERFACE lif${i}.`,
        `  INTERFACES lif${i - 1}.`,
        `  METHODS m${i}.`,
        'ENDINTERFACE.',
      );
    }
    intfLines.push('DATA lo TYPE REF TO lif400.', 'lo->§');
    const t2 = performance.now();
    const list = options(intfLines.join('\n'));
    assert.equal(list?.length, 401);
    assert.ok(performance.now() - t2 < 1000, '400-interface chain stayed linear');
  });

  it('does not resolve selector chains or completions through shadowed FOR/LET binders', () => {
    const doc = [
      'TYPES: BEGIN OF ty_a, foo TYPE i, END OF ty_a.',
      'DATA wa TYPE ty_a.',
      'DATA(lt) = VALUE tt( FOR wa IN it ( wa-foo§ ) ).',
    ].join('\n');
    assert.equal(declared(doc), null);
    assert.equal(declared(doc.replace('wa-foo§', 'wa§-foo')), '3: wa IN it ( wa-foo ) ).');
    assert.equal(options(doc.replace('wa-foo§', 'wa-§')), null);

    const callDoc = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run IMPORTING iv TYPE i.',
      'ENDCLASS.',
      'DATA obj TYPE REF TO lcl.',
      'DATA(lt) = VALUE tt( FOR obj IN it ( obj->run( iv§ = 1 ) ) ).',
    ].join('\n');
    assert.equal(declared(callDoc), null);

    // Bare method calls are not shadowed by a FOR/LET binder of the same name.
    const bareMethod = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS m IMPORTING p TYPE i RETURNING VALUE(r) TYPE i.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD m. ENDMETHOD.',
      '  METHOD run.',
      '    DATA(x) = VALUE #( FOR m IN it ( m( p§ = 1 ) ) ).',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(bareMethod), '3: p TYPE i RETURNING VALUE(r) TYPE i.');
  });

  it('handles composed-interface friends and cached constructor/static/spaced chains in occurrences', () => {
    const friendDoc = [
      'INTERFACE lif_a. ENDINTERFACE.',
      'INTERFACE lif_b. INTERFACES lif_a. ENDINTERFACE.',
      'CLASS lcl_target DEFINITION FRIENDS lif_a.',
      '  PRIVATE SECTION.',
      '    DATA mv_priv TYPE i.',
      'ENDCLASS.',
      'CLASS lcl_user DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif_b.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl_user IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA lo TYPE REF TO lcl_target.',
      '    WRITE lo->mv_priv§.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(friendDoc), '5: mv_priv TYPE i.');

    const convDoc = [
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    TYPES lcl TYPE i.',
      'ENDCLASS.',
      'DATA(lv) = CONV lcl=>lcl( 1 ).',
    ].join('\n');
    const convState = parsed(convDoc);
    const convTarget = nameAt(convState, convDoc.lastIndexOf('lcl'));
    assert.deepEqual(
      occurrences(convState, convTarget!).map((n) => n.from),
      [convDoc.indexOf('TYPES lcl') + 6, convDoc.lastIndexOf('lcl')],
    );

    const staticDoc = [
      'INTERFACE lif.',
      '  DATA lif TYPE i.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES lif.',
      'ENDCLASS.',
      'DATA(x) = lcl=>lif~lif.',
    ].join('\n');
    const staticState = parsed(staticDoc);
    const dataLif = nameAt(staticState, staticDoc.indexOf('DATA lif') + 5);
    assert.deepEqual(
      occurrences(staticState, dataLif!).map((n) => n.from),
      [staticDoc.indexOf('DATA lif') + 5],
    );

    const newChain = [
      'TYPES: BEGIN OF ty, comp TYPE i, END OF ty.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS get RETURNING VALUE(rs) TYPE ty.',
      'ENDCLASS.',
      'DATA(a) = NEW lcl( )->get( )-comp§.',
      'DATA(b) = NEW ty( )->comp.',
    ].join('\n');
    assert.equal(declared(newChain), '1: comp TYPE i, END OF ty.');
    assert.equal(
      declared(newChain.replace('comp§', 'comp').replace('NEW ty( )->comp', 'NEW ty( )->comp§')),
      '1: comp TYPE i, END OF ty.',
    );

    const extDoc = 'DATA lo TYPE REF TO cl_ext.\nlo->run( ).\nNEW cl_ext( )->run( ).';
    const extState = parsed(extDoc);
    assert.equal(occurrences(extState, nameAt(extState, extDoc.indexOf('run'))!).length, 2);
  });

  it('resolves chained PERFORM/INTERFACES, BEGIN OF MESH, WHEN TYPE INTO, and ASSIGN TO', () => {
    const perfDoc = 'FORM f1.\nENDFORM.\nFORM f2.\nENDFORM.\nPERFORM: f1, f2.';
    assert.equal(declared(mark(perfDoc, 'f1', 1)), '1: f1.');
    assert.equal(declared(mark(perfDoc, 'f2', 1)), '3: f2.');

    const intfDoc = [
      'INTERFACE lif1.',
      '  METHODS m1.',
      'ENDINTERFACE.',
      'INTERFACE lif2.',
      '  METHODS m2.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES: lif1, lif2.',
      'ENDCLASS.',
    ].join('\n');
    assert.equal(declared(mark(intfDoc, 'lif1', 1)), '1: lif1.');
    assert.equal(declared(mark(intfDoc, 'lif2', 1)), '4: lif2.');

    const meshDoc = [
      'TYPES: BEGIN OF MESH ty_m,',
      '         node TYPE STANDARD TABLE OF i WITH EMPTY KEY,',
      '       END OF MESH ty_m.',
      'DATA lm TYPE ty_m.',
      'WRITE lm-node.',
    ].join('\n');
    assert.equal(declared(mark(meshDoc, 'ty_m', 1)), '1: ty_m,');
    assert.equal(declared(mark(meshDoc, 'ty_m', 2)), '1: ty_m,');
    assert.equal(
      declared(mark(meshDoc, 'node', 1)),
      '2: node TYPE STANDARD TABLE OF i WITH EMPTY KEY,',
    );
    assert.deepEqual(labels(meshDoc.replace('lm-node.', 'lm-§')), ['node']);

    const whenDoc = [
      'CLASS lcl_sub DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS sub.',
      'ENDCLASS.',
      'DATA lo TYPE REF TO object.',
      'CASE TYPE OF lo.',
      '  WHEN TYPE lcl_sub INTO DATA(ls).',
      '    ls->sub( ).',
      'ENDCASE.',
    ].join('\n');
    assert.equal(declared(mark(whenDoc, 'sub', 3)), '3: sub.');
    assert.deepEqual(labels(whenDoc.replace('ls->sub( ).', 'ls->§')), ['sub']);

    const assignDoc = [
      'TYPES: BEGIN OF ty_s, comp TYPE i, END OF ty_s.',
      'TYPES: BEGIN OF ty_b, other TYPE i, END OF ty_b.',
      'DATA ls TYPE ty_s.',
      'ASSIGN ls TO FIELD-SYMBOL(<fs>).',
      'WRITE <fs>-comp.',
      'ASSIGN ls TO FIELD-SYMBOL(<fc>) CASTING TYPE ty_b.',
      'WRITE <fc>-other.',
    ].join('\n');
    assert.equal(declared(mark(assignDoc, 'comp', 1)), '1: comp TYPE i, END OF ty_s.');
    assert.deepEqual(labels(assignDoc.replace('<fs>-comp.', '<fs>-§')), ['comp']);
    assert.equal(declared(mark(assignDoc, 'other', 1)), '2: other TYPE i, END OF ty_b.');
    assert.deepEqual(labels(assignDoc.replace('<fc>-other.', '<fc>-§')), ['other']);

    const badEndMesh = [
      'DATA mesh TYPE i.',
      'TYPES: BEGIN OF MESH ty_m, node TYPE STANDARD TABLE OF i, END OF ty_m.',
    ].join('\n');
    assert.equal(
      declared(mark(badEndMesh, 'ty_m', 1)),
      '2: ty_m, node TYPE STANDARD TABLE OF i, END OF ty_m.',
    );
  });

  it('resolves table expression selector chains and rejects empty table bodies', () => {
    const doc = [
      'TYPES: BEGIN OF ty_sub, code TYPE i, END OF ty_sub.',
      'TYPES: BEGIN OF ty_item, id TYPE i, sub TYPE ty_sub, END OF ty_item.',
      'TYPES tt_items TYPE STANDARD TABLE OF ty_item WITH EMPTY KEY.',
      'TYPES tt_matrix TYPE STANDARD TABLE OF tt_items WITH EMPTY KEY.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA items TYPE tt_items.',
      '    METHODS get_tab RETURNING VALUE(rt) TYPE tt_items.',
      '    METHODS run.',
      'ENDCLASS.',
      'DATA lt TYPE tt_items.',
      'DATA lm TYPE tt_matrix.',
      'DATA lo TYPE REF TO lcl.',
      'DATA lt_obj TYPE STANDARD TABLE OF REF TO lcl WITH EMPTY KEY.',
      'DATA(a) = lt[ 1 ]-id.',
      'DATA(b) = lo->items[ id = 1 ]-sub-code.',
      'DATA(c) = lo->get_tab( )[ 1 ]-id.',
      'DATA(d) = lm[ 1 ][ 2 ]-sub-code.',
      'lt_obj[ 1 ]->run( ).',
      'DATA(e) = lt[]-id.',
    ].join('\n');
    assert.deepEqual(labels(doc.replace('lt[ 1 ]-id.', 'lt[ 1 ]-§')), ['id', 'sub']);
    assert.deepEqual(
      labels(doc.replace('lo->items[ id = 1 ]-sub-code.', 'lo->items[ id = 1 ]-sub-§')),
      ['code'],
    );
    assert.deepEqual(labels(doc.replace('lo->get_tab( )[ 1 ]-id.', 'lo->get_tab( )[ 1 ]-§')), [
      'id',
      'sub',
    ]);
    assert.deepEqual(labels(doc.replace('lm[ 1 ][ 2 ]-sub-code.', 'lm[ 1 ][ 2 ]-sub-§')), ['code']);
    assert.deepEqual(labels(doc.replace('lt_obj[ 1 ]->run( ).', 'lt_obj[ 1 ]->§')), [
      'items',
      'get_tab',
      'run',
    ]);
    assert.equal(labels(doc.replace('lt[]-id.', 'lt[]-§')), null);

    assert.equal(
      declared(doc.replace('lt[ 1 ]-id.', 'lt[ 1 ]-id§.')),
      '2: id TYPE i, sub TYPE ty_sub, END OF ty_item.',
    );
    assert.equal(
      declared(doc.replace('lo->items[ id = 1 ]-sub-code.', 'lo->items[ id = 1 ]-sub-code§.')),
      '1: code TYPE i, END OF ty_sub.',
    );
    assert.equal(
      declared(doc.replace('lo->get_tab( )[ 1 ]-id.', 'lo->get_tab( )[ 1 ]-id§.')),
      '2: id TYPE i, sub TYPE ty_sub, END OF ty_item.',
    );
    assert.equal(
      declared(doc.replace('lm[ 1 ][ 2 ]-sub-code.', 'lm[ 1 ][ 2 ]-sub-code§.')),
      '1: code TYPE i, END OF ty_sub.',
    );
    assert.equal(declared(doc.replace('lt_obj[ 1 ]->run( ).', 'lt_obj[ 1 ]->run§( ).')), '9: run.');
    assert.equal(declared(doc.replace('lt[]-id.', 'lt[]-id§.')), null);
  });

  it('types FOR IN and LET expression binders without self-recursion or outer leaks', () => {
    const doc = [
      'TYPES: BEGIN OF ty_sub, code TYPE i, END OF ty_sub.',
      'TYPES: BEGIN OF ty_item, id TYPE i, detail TYPE ty_sub, END OF ty_item.',
      'TYPES tt_items TYPE STANDARD TABLE OF ty_item WITH EMPTY KEY.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run.',
      'ENDCLASS.',
      'DATA lt TYPE tt_items.',
      'DATA ls TYPE ty_item.',
      'DATA(r1) = VALUE string_table( FOR wa IN lt ( wa-id ) ).',
      'DATA(r2) = CONV i( LET item = ls IN item-id ).',
      'DATA(r3) = CONV i( LET item2 = lt[ 1 ] IN item2-id ).',
      'DATA(r4) = VALUE string_table( FOR row IN lt LET sub = row-detail IN ( sub-code ) ).',
      'DATA(r5) = CONV i( LET ls = ls-detail IN ls-code ).',
      'DATA(r6) = CONV i( LET o = NEW lcl( ) IN o->run( ) ).',
    ].join('\n');
    assert.deepEqual(labels(doc.replace('( wa-id )', '( wa-§ )')), ['id', 'detail']);
    assert.ok(labels(doc.replace('( wa-id )', '( w§ )'))?.includes('wa'));
    assert.deepEqual(labels(doc.replace('IN item-id', 'IN item-§')), ['id', 'detail']);
    assert.deepEqual(labels(doc.replace('IN item2-id', 'IN item2-§')), ['id', 'detail']);
    assert.deepEqual(labels(doc.replace('( sub-code )', '( sub-§ )')), ['code']);
    assert.deepEqual(labels(doc.replace('IN ls-code', 'IN ls-§')), ['code']);
    assert.deepEqual(labels(doc.replace('IN o->run( )', 'IN o->§')), ['run']);

    assert.equal(declared(doc.replace('( wa-id )', '( wa§-id )')), '10: wa IN lt ( wa-id ) ).');
    assert.equal(
      declared(doc.replace('( wa-id )', '( wa-id§ )')),
      '2: id TYPE i, detail TYPE ty_sub, END OF ty_item.',
    );
    assert.equal(
      declared(doc.replace('( sub-code )', '( sub-code§ )')),
      '1: code TYPE i, END OF ty_sub.',
    );
    assert.equal(
      declared(doc.replace('IN ls-code', 'IN ls-code§')),
      '1: code TYPE i, END OF ty_sub.',
    );
    assert.equal(declared(doc.replace('IN o->run( )', 'IN o->run§( )')), '6: run.');
  });

  it('handles LET constructor chains/REF #, FOR GROUPS, FOR x IN x, deref table rows, and binder call keys', () => {
    const doc = [
      'TYPES: BEGIN OF ty, id TYPE i, END OF ty.',
      'TYPES tt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    TYPES: BEGIN OF ts, foo TYPE i, END OF ts.',
      '    METHODS get RETURNING VALUE(rs) TYPE ty.',
      'ENDCLASS.',
      'DATA ls TYPE ty.',
      'DATA refs TYPE STANDARD TABLE OF REF TO ty WITH EMPTY KEY.',
      'DATA(a) = VALUE tt( )[ 1 ].',
      'WRITE a-id.',
      'WRITE refs[ 1 ]->*-id.',
      'DATA(b) = CONV i( LET x = NEW lcl( )->get( ) IN x-id ).',
      'DATA(c) = CONV i( LET y = VALUE lcl=>ts( ) IN y-foo ).',
      'DATA(d) = CONV i( LET r = REF #( ls ) IN r->id ).',
    ].join('\n');
    assert.deepEqual(labels(doc.replace('WRITE a-id.', 'WRITE a-§.')), ['id']);
    assert.deepEqual(labels(doc.replace('WRITE refs[ 1 ]->*-id.', 'WRITE refs[ 1 ]->*-§.')), [
      'id',
    ]);
    assert.deepEqual(labels(doc.replace('IN x-id', 'IN x-§')), ['id']);
    assert.deepEqual(labels(doc.replace('IN y-foo', 'IN y-§')), ['foo']);
    assert.deepEqual(labels(doc.replace('IN r->id', 'IN r->§')), ['id']);
    assert.equal(declared(doc.replace('IN x-id', 'IN x-id§')), '1: id TYPE i, END OF ty.');
    assert.equal(declared(doc.replace('IN y-foo', 'IN y-foo§')), '5: foo TYPE i, END OF ts.');
    assert.equal(declared(doc.replace('IN r->id', 'IN r->id§')), '1: id TYPE i, END OF ty.');

    // FOR GROUPS g OF wa IN lt and FOR x IN x self-shadowing.
    const forDoc = [
      'TYPES: BEGIN OF ty, id TYPE i, END OF ty.',
      'DATA lt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
      'DATA wa TYPE ty.',
      'DATA(g1) = VALUE string_table( FOR GROUPS g OF wa IN lt GROUP BY wa-id ( g ) ).',
      'DATA(g2) = VALUE string_table( FOR lt IN lt ( lt-id ) ).',
    ].join('\n');
    assert.equal(
      declared(forDoc.replace('GROUP BY wa-id', 'GROUP BY wa§-id')),
      '4: wa IN lt GROUP BY wa-id ( g ) ).',
    );
    assert.equal(
      declared(forDoc.replace('GROUP BY wa-id', 'GROUP BY wa-id§')),
      '1: id TYPE i, END OF ty.',
    );
    assert.equal(
      declared(forDoc.replace('FOR lt IN lt', 'FOR lt IN lt§')),
      '2: lt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
    );
    assert.equal(declared(forDoc.replace('( lt-id )', '( lt-id§ )')), '1: id TYPE i, END OF ty.');

    // Separate typed FOR binders with the same name do not collide on callIdentity memo keys.
    const callDoc = [
      'CLASS lcl_a DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run IMPORTING p TYPE i RETURNING VALUE(r) TYPE i.',
      'ENDCLASS.',
      'CLASS lcl_b DEFINITION.',
      '  PUBLIC SECTION.',
      '    METHODS run IMPORTING p TYPE i RETURNING VALUE(r) TYPE i.',
      'ENDCLASS.',
      'FORM f.',
      '  DATA lt_a TYPE STANDARD TABLE OF REF TO lcl_a WITH EMPTY KEY.',
      '  DATA lt_b TYPE STANDARD TABLE OF REF TO lcl_b WITH EMPTY KEY.',
      '  DATA(x) = VALUE i( FOR wa IN lt_a ( wa->run( p = 1 ) ) ).',
      '  DATA(y) = VALUE i( FOR wa IN lt_b ( wa->run( p = 1 ) ) ).',
      'ENDFORM.',
    ].join('\n');
    const callState = parsed(callDoc);
    const pa = nameAt(callState, callDoc.indexOf('IMPORTING p') + 10)!;
    const pb = nameAt(callState, callDoc.lastIndexOf('IMPORTING p') + 10)!;
    assert.deepEqual(
      occurrences(callState, pa).map((n) => n.from),
      [callDoc.indexOf('IMPORTING p') + 10, callDoc.indexOf('p = 1')],
    );
    assert.deepEqual(
      occurrences(callState, pb).map((n) => n.from),
      [callDoc.lastIndexOf('IMPORTING p') + 10, callDoc.lastIndexOf('p = 1')],
    );

    // REF #( lt[ 1 ] ), FOR GROUPS g OF wa IN g, FOR m IN GROUP g, and shadowed lt[ 1 ]->m( p = ... ).
    const refTab = [
      'TYPES: BEGIN OF ty, id TYPE i, END OF ty.',
      'DATA lt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
      'DATA(x) = CONV i( LET lr = REF #( lt[ 1 ] ) IN lr->id ).',
      'DATA(y) = VALUE string_table( FOR GROUPS g OF wa IN lt GROUP BY wa-id FOR m IN GROUP g ( m-id ) ).',
    ].join('\n');
    assert.deepEqual(labels(refTab.replace('IN lr->id', 'IN lr->§')), ['id']);
    assert.deepEqual(labels(refTab.replace('( m-id )', '( m-§ )')), ['id']);
    assert.equal(declared(refTab.replace('( m-id )', '( m-id§ )')), '1: id TYPE i, END OF ty.');

    // Nested FOR m IN GROUP g inside an inner REDUCE/VALUE ParenGroup.
    const nestedGrp = [
      'TYPES: BEGIN OF ty, id TYPE i, END OF ty.',
      'DATA lt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
      'DATA(x) = VALUE string_table( FOR GROUPS g OF wa IN lt GROUP BY wa-id ( VALUE #( FOR m IN GROUP g ( m-id ) ) ) ).',
    ].join('\n');
    assert.deepEqual(labels(nestedGrp.replace('( m-id )', '( m-§ )')), ['id']);
    assert.equal(declared(nestedGrp.replace('( m-id )', '( m-id§ )')), '1: id TYPE i, END OF ty.');

    const grpSelf = [
      'TYPES: BEGIN OF ty, id TYPE i, END OF ty.',
      'DATA g TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
      'DATA(a) = VALUE string_table( FOR GROUPS g OF wa IN g GROUP BY wa-id ( g ) ).',
    ].join('\n');
    assert.equal(
      declared(grpSelf.replace('IN g GROUP', 'IN g§ GROUP')),
      '2: g TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
    );

    const shadowTab = [
      'CLASS lcl_a DEFINITION. PUBLIC SECTION. METHODS m IMPORTING p TYPE i. ENDCLASS.',
      'CLASS lcl_b DEFINITION. PUBLIC SECTION. METHODS m IMPORTING p TYPE i. ENDCLASS.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    DATA lt TYPE STANDARD TABLE OF REF TO lcl_a WITH EMPTY KEY.',
      '    METHODS run.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD run.',
      '    lt[ 1 ]->m( p = 1 ).',
      '    DATA lt TYPE STANDARD TABLE OF REF TO lcl_b WITH EMPTY KEY.',
      '    lt[ 1 ]->m( p = 2 ).',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const st = parsed(shadowTab);
    const p1 = nameAt(st, shadowTab.indexOf('IMPORTING p') + 10)!;
    const p2 = nameAt(st, shadowTab.lastIndexOf('IMPORTING p') + 10)!;
    assert.deepEqual(
      occurrences(st, p1).map((n) => n.from),
      [shadowTab.indexOf('IMPORTING p') + 10, shadowTab.indexOf('p = 1')],
    );
    assert.deepEqual(
      occurrences(st, p2).map((n) => n.from),
      [shadowTab.lastIndexOf('IMPORTING p') + 10, shadowTab.indexOf('p = 2')],
    );

    // FORM header name occurrences include both internal and external PERFORM callers.
    const formDoc = 'FORM foo. PERFORM foo. ENDFORM. PERFORM foo.';
    const formState = parsed(formDoc);
    assert.deepEqual(
      occurrences(formState, nameAt(formState, 5)!).map((n) => n.from),
      [5, 18, 40],
    );
    assert.deepEqual(
      occurrences(formState, nameAt(formState, 18)!).map((n) => n.from),
      [5, 18, 40],
    );

    // Unescaped Open SQL column names do not resolve to same-named ABAP variables.
    const sqlDoc = 'DATA matnr TYPE i. SELECT SINGLE matnr FROM mara INTO @matnr.';
    const sqlState = parsed(sqlDoc);
    assert.ok(nameAt(sqlState, sqlDoc.indexOf('matnr FROM')) === null);
    assert.deepEqual(
      occurrences(sqlState, nameAt(sqlState, 5)!).map((n) => n.from),
      [5, sqlDoc.indexOf('@matnr')],
    );

    // INTO CORRESPONDING FIELDS OF, dynamic (lv_tab), @<row>-matnr, CTEs, parenthesized @, classic WHERE.
    const corrDoc = 'DATA ls TYPE i. SELECT SINGLE * FROM mara INTO CORRESPONDING FIELDS OF ls.';
    const corrState = parsed(corrDoc);
    assert.deepEqual(
      occurrences(corrState, nameAt(corrState, 5)!).map((n) => n.from),
      [5, corrDoc.lastIndexOf('ls')],
    );

    const dynDoc =
      'DATA lv_tab TYPE string. SELECT (lv_tab) FROM (lv_tab) WHERE (lv_tab) INTO TABLE @lt.';
    const dynState = parsed(dynDoc);
    assert.deepEqual(
      occurrences(dynState, nameAt(dynState, 5)!).map((n) => n.from),
      [
        5,
        dynDoc.indexOf('(lv_tab)') + 1,
        dynDoc.indexOf('FROM (lv_tab)') + 6,
        dynDoc.indexOf('WHERE (lv_tab)') + 7,
      ],
    );

    const fsHostDoc = [
      'TYPES: BEGIN OF ty, matnr TYPE i, END OF ty.',
      'FIELD-SYMBOLS <row> TYPE ty.',
      'SELECT * FROM mara WHERE matnr = @<row>-matnr§ INTO TABLE @lt.',
    ].join('\n');
    assert.equal(declared(fsHostDoc), '1: matnr TYPE i, END OF ty.');

    const parenHostDoc =
      'DATA matnr TYPE i. SELECT SINGLE matnr FROM mara INTO ( @lv ) WHERE ( matnr = @id ).';
    const parenHostState = parsed(parenHostDoc);
    assert.deepEqual(
      occurrences(parenHostState, nameAt(parenHostState, 5)!).map((n) => n.from),
      [5],
    );

    const cteDoc =
      'DATA matnr TYPE i. WITH +cte AS ( SELECT matnr FROM mara ) SELECT matnr FROM +cte INTO TABLE @DATA(lt).';
    const cteState = parsed(cteDoc);
    assert.deepEqual(
      occurrences(cteState, nameAt(cteState, 5)!).map((n) => n.from),
      [5],
    );

    const classicSqlDoc =
      'DATA matnr TYPE i. DATA lv TYPE i. SELECT SINGLE matnr FROM mara INTO lv WHERE matnr = lv.';
    const classicSqlState = parsed(classicSqlDoc);
    assert.deepEqual(
      occurrences(classicSqlState, nameAt(classicSqlState, 5)!).map((n) => n.from),
      [5],
    );
    assert.deepEqual(
      occurrences(classicSqlState, nameAt(classicSqlState, classicSqlDoc.indexOf('lv'))!).map(
        (n) => n.from,
      ),
      [
        classicSqlDoc.indexOf('lv'),
        classicSqlDoc.indexOf('INTO lv') + 5,
        classicSqlDoc.lastIndexOf('lv'),
      ],
    );

    // Aggregate MAX( matnr ), subquery/CTE host-escape inheritance, NOT IN, and @<tab>[ 1 ]-matnr.
    const aggState = parsed('DATA matnr TYPE i. SELECT MAX( matnr ) FROM mara INTO @lv.');
    assert.deepEqual(
      occurrences(aggState, nameAt(aggState, 5)!).map((n) => n.from),
      [5],
    );

    const subEscState = parsed(
      'DATA matnr TYPE i. SELECT SINGLE * FROM mara INTO @ls WHERE EXISTS ( SELECT * FROM makt WHERE maktx = matnr ).',
    );
    assert.deepEqual(
      occurrences(subEscState, nameAt(subEscState, 5)!).map((n) => n.from),
      [5],
    );

    const notInState = parsed(
      'DATA matnr TYPE i. SELECT SINGLE * FROM mara INTO ls WHERE matnr NOT IN s_mat.',
    );
    assert.deepEqual(
      occurrences(notInState, nameAt(notInState, 5)!).map((n) => n.from),
      [5],
    );

    const fsTabDoc = [
      'TYPES: BEGIN OF ty, matnr TYPE i, END OF ty.',
      'FIELD-SYMBOLS <tab> TYPE STANDARD TABLE OF ty.',
      'SELECT * FROM mara WHERE matnr = @<tab>[ 1 ]-matnr§ INTO TABLE @lt.',
    ].join('\n');
    assert.equal(declared(fsTabDoc), '1: matnr TYPE i, END OF ty.');
    assert.deepEqual(labels(fsTabDoc.replace('matnr§', '§')), ['matnr']);

    // Host table index `[ idx ]`, OPEN CURSOR / UPDATE / DELETE FROM, and IN ( matnr ) list.
    const idxDoc =
      'DATA idx TYPE i. SELECT * FROM mara WHERE matnr = @<tab>[ idx ]-matnr INTO TABLE @out.';
    const idxState = parsed(idxDoc);
    assert.deepEqual(
      occurrences(idxState, nameAt(idxState, 5)!).map((n) => n.from),
      [5, idxDoc.indexOf('[ idx ]') + 2],
    );

    const dmlDoc = [
      'DATA matnr TYPE i.',
      'OPEN CURSOR @cur FOR SELECT matnr FROM mara.',
      'UPDATE mara SET matnr = @lv WHERE matnr = @old.',
      'DELETE FROM mara WHERE matnr = @lv.',
      'SELECT SINGLE * FROM mara INTO @ls WHERE matnr IN ( matnr ).',
    ].join('\n');
    const dmlState = parsed(dmlDoc);
    assert.deepEqual(
      occurrences(dmlState, nameAt(dmlState, 5)!).map((n) => n.from),
      [5],
    );

    // Classic UPDATE FROM wa / FROM TABLE itab and dynamic SELECT DISTINCT/SINGLE / UPDATE (var).
    const updWaDoc = 'DATA wa TYPE mara. UPDATE mara FROM wa.';
    const updWaState = parsed(updWaDoc);
    assert.deepEqual(
      occurrences(updWaState, nameAt(updWaState, 5)!).map((n) => n.from),
      [5, updWaDoc.lastIndexOf('wa')],
    );

    const dynModDoc =
      'DATA cols TYPE string. DATA dbtab TYPE string. SELECT DISTINCT (cols) FROM mara INTO TABLE @itab. UPDATE (dbtab) SET matnr = @lv.';
    const dynModState = parsed(dynModDoc);
    assert.deepEqual(
      occurrences(dynModState, nameAt(dynModState, 5)!).map((n) => n.from),
      [5, dynModDoc.indexOf('(cols)') + 1],
    );
    assert.deepEqual(
      occurrences(dynModState, nameAt(dynModState, dynModDoc.indexOf('dbtab'))!).map((n) => n.from),
      [dynModDoc.indexOf('dbtab'), dynModDoc.indexOf('(dbtab)') + 1],
    );

    // Parenthesized SQL arithmetic, INSERT/MODIFY/DELETE dbtab FROM @wa, and AND (cond_text).
    const parenArithState = parsed('DATA qty TYPE i. SELECT SINGLE ( qty ) + 1 FROM ztab INTO @x.');
    assert.deepEqual(
      occurrences(parenArithState, nameAt(parenArithState, 5)!).map((n) => n.from),
      [5],
    );

    const dbModState = parsed(
      'DATA mara TYPE i.\nINSERT mara FROM @wa.\nMODIFY mara FROM @wa.\nDELETE mara FROM @wa.',
    );
    assert.deepEqual(
      occurrences(dbModState, nameAt(dbModState, 5)!).map((n) => n.from),
      [5],
    );

    const andDynDoc =
      'DATA cond_text TYPE string. SELECT * FROM mara WHERE matnr = @x AND (cond_text) INTO TABLE @y.';
    const andDynState = parsed(andDynDoc);
    assert.deepEqual(
      occurrences(andDynState, nameAt(andDynState, 5)!).map((n) => n.from),
      [5, andDynDoc.indexOf('(cond_text)') + 1],
    );

    // Internal-table DELETE FROM range, INSERT INTO dbtab VALUES, and spaced `( qty ) AS total`.
    const delItabDoc =
      'DATA lt_rows TYPE STANDARD TABLE OF i WITH EMPTY KEY.\nDELETE lt_rows FROM 2 TO 4.';
    const delItabState = parsed(delItabDoc);
    assert.deepEqual(
      occurrences(delItabState, nameAt(delItabState, 5)!).map((n) => n.from),
      [5, delItabDoc.lastIndexOf('lt_rows')],
    );

    const insIntoState = parsed('DATA mara TYPE i.\nINSERT INTO mara VALUES @wa.');
    assert.deepEqual(
      occurrences(insIntoState, nameAt(insIntoState, 5)!).map((n) => n.from),
      [5],
    );

    const spacedColState = parsed(
      'DATA qty TYPE i.\nSELECT SINGLE ( qty ) AS total FROM ztab INTO @DATA(x).',
    );
    assert.deepEqual(
      occurrences(spacedColState, nameAt(spacedColState, 5)!).map((n) => n.from),
      [5],
    );

    // DB DML with USING CLIENT / CONNECTION additions and dynamic INSERT INTO (lv_table).
    const dmlAddState = parsed(
      [
        'DATA mara TYPE string.',
        'INSERT mara USING CLIENT @mandt FROM @wa.',
        'MODIFY mara USING CLIENT @mandt FROM @wa.',
        'DELETE mara CONNECTION con FROM @wa.',
      ].join('\n'),
    );
    assert.deepEqual(
      occurrences(dmlAddState, nameAt(dmlAddState, 5)!).map((n) => n.from),
      [5],
    );

    const dynInsIntoDoc = 'DATA lv_table TYPE string.\nINSERT INTO (lv_table) VALUES @wa.';
    const dynInsIntoState = parsed(dynInsIntoDoc);
    assert.deepEqual(
      occurrences(dynInsIntoState, nameAt(dynInsIntoState, 5)!).map((n) => n.from),
      [5, dynInsIntoDoc.indexOf('(lv_table)') + 1],
    );

    // Internal-table DELETE USING KEY preserves variable resolution (range and WHERE forms).
    const delKeyDoc = [
      'DATA itab TYPE STANDARD TABLE OF i WITH NON-UNIQUE SORTED KEY sec COMPONENTS table_line.',
      'DELETE itab USING KEY sec FROM 2 TO 4.',
      'DELETE itab USING KEY sec WHERE table_line = 1.',
    ].join('\n');
    const delKeyState = parsed(delKeyDoc);
    assert.deepEqual(
      occurrences(delKeyState, nameAt(delKeyState, 5)!).map((n) => n.from),
      [
        5,
        delKeyDoc.indexOf('DELETE itab USING KEY sec FROM') + 7,
        delKeyDoc.indexOf('DELETE itab USING KEY sec WHERE') + 7,
      ],
    );

    // Static CONNECTION con is a DB connection name; dynamic CONNECTION (con) resolves as ABAP variable.
    const staticConState = parsed(
      [
        'DATA con TYPE string.',
        'INSERT mara CONNECTION con FROM @wa.',
        'SELECT * FROM mara CONNECTION con INTO TABLE @lt.',
      ].join('\n'),
    );
    assert.deepEqual(
      occurrences(staticConState, nameAt(staticConState, 5)!).map((n) => n.from),
      [5],
    );

    const dynConDoc = [
      'DATA con TYPE string.',
      'INSERT mara CONNECTION (con) FROM @wa.',
      'SELECT * FROM mara CONNECTION (con) INTO TABLE @lt.',
    ].join('\n');
    const dynConState = parsed(dynConDoc);
    assert.deepEqual(
      occurrences(dynConState, nameAt(dynConState, 5)!).map((n) => n.from),
      [5, dynConDoc.indexOf('(con)') + 1, dynConDoc.lastIndexOf('(con)') + 1],
    );

    // Classic Open SQL JOIN qualified column (`b~matnr`) does not resolve to an ABAP interface member.
    const joinDoc = [
      'INTERFACE b.',
      '  DATA matnr TYPE i.',
      'ENDINTERFACE.',
      'SELECT SINGLE a~matnr INTO lv FROM mara AS a INNER JOIN makt AS b ON a~matnr = b~matnr.',
    ].join('\n');
    const joinState = parsed(joinDoc);
    const matnrDecl = joinDoc.indexOf('matnr TYPE i');
    assert.deepEqual(
      occurrences(joinState, nameAt(joinState, matnrDecl)!).map((n) => n.from),
      [matnrDecl],
    );

    // Classic Open SQL RHS interface attribute (`mara~attr`) resolves when `mara` is not a query source.
    const intfRhsDoc = [
      'INTERFACE mara.',
      '  DATA attr TYPE c LENGTH 18.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES mara.',
      '    METHODS m.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD m.',
      '    DATA lv TYPE c LENGTH 18.',
      '    SELECT SINGLE matnr FROM makt INTO lv WHERE matnr = mara~attr.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const intfRhsState = parsed(intfRhsDoc);
    const attrDecl = intfRhsDoc.indexOf('attr TYPE c');
    const attrUse = intfRhsDoc.lastIndexOf('attr');
    assert.deepEqual(
      occurrences(intfRhsState, nameAt(intfRhsState, attrDecl)!).map((n) => n.from),
      [attrDecl, attrUse],
    );

    // Dynamic JOIN alias `(lv_tab) AS b` is a visible SQL qualifier, not an interface attribute.
    const dynJoinDoc = [
      'INTERFACE b.',
      '  DATA matnr TYPE i.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES b.',
      '    METHODS m.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD m.',
      "    DATA lv_tab TYPE string VALUE 'MAKT'.",
      '    DATA lv TYPE i.',
      '    SELECT SINGLE a~matnr INTO lv FROM mara AS a INNER JOIN (lv_tab) AS b ON a~matnr = b~matnr.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const dynJoinState = parsed(dynJoinDoc);
    const dynMatnrDecl = dynJoinDoc.indexOf('matnr TYPE i');
    assert.deepEqual(
      occurrences(dynJoinState, nameAt(dynJoinState, dynMatnrDecl)!).map((n) => n.from),
      [dynMatnrDecl],
    );

    // Classic host variable inside a parenthesized join's ON clause retains occurrences.
    const groupedOnDoc = [
      'DATA lv_lang TYPE string.',
      'SELECT SINGLE a~matnr INTO lv FROM ( mara AS a INNER JOIN makt AS b ON a~matnr = b~matnr AND b~spras = lv_lang ).',
    ].join('\n');
    const groupedOnState = parsed(groupedOnDoc);
    assert.deepEqual(
      occurrences(groupedOnState, nameAt(groupedOnState, 5)!).map((n) => n.from),
      [5, groupedOnDoc.lastIndexOf('lv_lang')],
    );

    // Dynamic first source `(lv_tab)` inside a parenthesized join retains variable resolution.
    const groupedDynDoc = [
      'DATA lv_tab TYPE string.',
      'SELECT SINGLE a~matnr INTO lv FROM ( (lv_tab) AS a INNER JOIN makt AS b ON a~matnr = b~matnr ).',
    ].join('\n');
    const groupedDynState = parsed(groupedDynDoc);
    assert.deepEqual(
      occurrences(groupedDynState, nameAt(groupedDynState, 5)!).map((n) => n.from),
      [5, groupedDynDoc.indexOf('(lv_tab)') + 1],
    );

    // Escaped host-variable substring offset and length operands retain ABAP variable resolution.
    const hostSubstrDoc = [
      'DATA lv_off TYPE i.',
      'DATA lv_len TYPE i.',
      'DATA lv_text TYPE c LENGTH 40.',
      'DATA lv TYPE mara-matnr.',
      'SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+lv_off(lv_len) INTO @lv.',
    ].join('\n');
    const hostSubstrState = parsed(hostSubstrDoc);
    const offDecl = hostSubstrDoc.indexOf('lv_off');
    const lenDecl = hostSubstrDoc.indexOf('lv_len');
    assert.deepEqual(
      occurrences(hostSubstrState, nameAt(hostSubstrState, offDecl)!).map((n) => n.from),
      [offDecl, hostSubstrDoc.lastIndexOf('lv_off')],
    );
    assert.deepEqual(
      occurrences(hostSubstrState, nameAt(hostSubstrState, lenDecl)!).map((n) => n.from),
      [lenDecl, hostSubstrDoc.lastIndexOf('lv_len')],
    );

    // Chained offset (`ls_pos-off`) and field-symbol offset (`<off>`) preserve length/offset resolution.
    const chainedSubstrDoc = [
      'DATA: BEGIN OF ls_pos, off TYPE i, END OF ls_pos.',
      'FIELD-SYMBOLS <off> TYPE i.',
      'DATA lv_len TYPE i.',
      'DATA lv_text TYPE c LENGTH 40.',
      'SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+ls_pos-off(lv_len) INTO @lv.',
      'SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+<off>(lv_len) INTO @lv.',
    ].join('\n');
    const chainedSubstrState = parsed(chainedSubstrDoc);
    const fsOffDecl = chainedSubstrDoc.indexOf('<off>');
    const chainedLenDecl = chainedSubstrDoc.indexOf('lv_len');
    assert.deepEqual(
      occurrences(chainedSubstrState, nameAt(chainedSubstrState, fsOffDecl)!).map((n) => n.from),
      [fsOffDecl, chainedSubstrDoc.lastIndexOf('<off>')],
    );
    assert.deepEqual(
      occurrences(chainedSubstrState, nameAt(chainedSubstrState, chainedLenDecl)!).map(
        (n) => n.from,
      ),
      [
        chainedLenDecl,
        chainedSubstrDoc.indexOf('(lv_len)') + 1,
        chainedSubstrDoc.lastIndexOf('(lv_len)') + 1,
      ],
    );

    // Escaped (`+!lv_off`) and namespaced (`+/abc/cl_pos=>off`) offsets preserve length/offset resolution.
    const escapedOffDoc = [
      'DATA lv_off TYPE i.',
      'DATA lv_len TYPE i.',
      'SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+!lv_off(lv_len) INTO @lv.',
      'SELECT SINGLE matnr FROM mara WHERE matnr = @lv_text+/abc/cl_pos=>off(lv_len) INTO @lv.',
    ].join('\n');
    const escapedOffState = parsed(escapedOffDoc);
    const escOffDecl = escapedOffDoc.indexOf('lv_off');
    const escLenDecl = escapedOffDoc.indexOf('lv_len');
    assert.deepEqual(
      occurrences(escapedOffState, nameAt(escapedOffState, escOffDecl)!).map((n) => n.from),
      [escOffDecl, escapedOffDoc.lastIndexOf('lv_off')],
    );
    assert.deepEqual(
      occurrences(escapedOffState, nameAt(escapedOffState, escLenDecl)!).map((n) => n.from),
      [
        escLenDecl,
        escapedOffDoc.indexOf('(lv_len)') + 1,
        escapedOffDoc.lastIndexOf('(lv_len)') + 1,
      ],
    );

    // Escaped host root `@!lv+off(len)` resolves `@!lv`, `off`, and `len`.
    const escHostDoc = [
      'DATA lv TYPE c LENGTH 40.',
      'DATA off TYPE i.',
      'DATA len TYPE i.',
      'SELECT SINGLE matnr FROM mara WHERE matnr = @!lv+off(len) INTO @lv.',
    ].join('\n');
    const escHostState = parsed(escHostDoc);
    const lvDecl = escHostDoc.indexOf('lv TYPE');
    const offDecl2 = escHostDoc.indexOf('off TYPE');
    const lenDecl2 = escHostDoc.indexOf('len TYPE');
    assert.deepEqual(
      occurrences(escHostState, nameAt(escHostState, lvDecl)!).map((n) => n.from),
      [lvDecl, escHostDoc.indexOf('@!lv'), escHostDoc.lastIndexOf('@lv')],
    );
    assert.deepEqual(
      occurrences(escHostState, nameAt(escHostState, offDecl2)!).map((n) => n.from),
      [offDecl2, escHostDoc.indexOf('+off') + 1],
    );
    assert.deepEqual(
      occurrences(escHostState, nameAt(escHostState, lenDecl2)!).map((n) => n.from),
      [lenDecl2, escHostDoc.indexOf('(len)') + 1],
    );

    // Chained SELECT resets clause context and host-escape detection per branch.
    const chainedDoc = [
      'DATA matnr TYPE i.',
      'DATA lv TYPE i.',
      'SELECT SINGLE: matnr FROM mara INTO lv, matnr FROM mara INTO lv.',
    ].join('\n');
    const chainedState = parsed(chainedDoc);
    const chainedMatnrDecl = chainedDoc.indexOf('matnr TYPE');
    assert.ok(nameAt(chainedState, chainedDoc.lastIndexOf('matnr')) === null);
    assert.deepEqual(
      occurrences(chainedState, nameAt(chainedState, chainedMatnrDecl)!).map((n) => n.from),
      [chainedMatnrDecl],
    );

    const mixedEscapeChain = [
      'DATA lv TYPE i.',
      'SELECT SINGLE: matnr FROM mara WHERE matnr = @lv INTO @lv,',
      '               matnr FROM mara WHERE matnr = lv INTO lv.',
    ].join('\n');
    const mixedState = parsed(mixedEscapeChain);
    const mixedLvDecl = mixedEscapeChain.indexOf('lv TYPE');
    assert.deepEqual(
      occurrences(mixedState, nameAt(mixedState, mixedLvDecl)!).map((n) => n.from),
      [
        mixedLvDecl,
        mixedEscapeChain.indexOf('@lv'),
        mixedEscapeChain.indexOf('INTO @lv') + 5,
        mixedEscapeChain.indexOf('= lv') + 2,
        mixedEscapeChain.lastIndexOf('lv'),
      ],
    );

    // Chained DML with host escape in a later branch still classifies table as DB table.
    const chainedDml = ['DATA mara TYPE i.', 'DATA ls TYPE i.', 'MODIFY mara FROM: ls, @ls.'].join(
      '\n',
    );
    const chainedDmlState = parsed(chainedDml);
    assert.ok(nameAt(chainedDmlState, chainedDml.indexOf('MODIFY mara') + 7) === null);

    // Chained SELECT isolates table qualifiers per branch so branch 1 `mara` does not shadow branch 2 `mara~attr`.
    const chainedQual = [
      'INTERFACE mara.',
      '  DATA attr TYPE i.',
      'ENDINTERFACE.',
      'CLASS lcl DEFINITION.',
      '  PUBLIC SECTION.',
      '    INTERFACES mara.',
      '    METHODS m.',
      'ENDCLASS.',
      'CLASS lcl IMPLEMENTATION.',
      '  METHOD m.',
      '    DATA lv TYPE i.',
      '    SELECT SINGLE: matnr FROM mara INTO lv,',
      '                   matnr FROM makt INTO lv WHERE matnr = mara~attr.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    ].join('\n');
    const chainedQualState = parsed(chainedQual);
    const chainedAttrUse = chainedQual.indexOf('mara~attr') + 5;
    assert.equal(
      declarationOf(chainedQualState, nameAt(chainedQualState, chainedAttrUse)!)?.from,
      chainedQual.indexOf('attr TYPE'),
    );

    // 3+ chained SQL branches binary-search branchAt cleanly for earlier, middle, and later branches.
    const threeBranchDoc = [
      'DATA lv TYPE i.',
      'SELECT SINGLE: matnr FROM mara WHERE matnr = lv INTO lv,',
      '               matnr FROM makt WHERE matnr = @lv INTO @lv,',
      '               matnr FROM marc WHERE matnr = lv INTO lv.',
    ].join('\n');
    const threeBranchState = parsed(threeBranchDoc);
    const threeLvDecl = threeBranchDoc.indexOf('lv TYPE');
    assert.deepEqual(
      occurrences(threeBranchState, nameAt(threeBranchState, threeLvDecl)!).map((n) => n.from),
      [
        threeLvDecl,
        threeBranchDoc.indexOf('= lv') + 2,
        threeBranchDoc.indexOf('INTO lv') + 5,
        threeBranchDoc.indexOf('@lv'),
        threeBranchDoc.indexOf('INTO @lv') + 5,
        threeBranchDoc.lastIndexOf('= lv') + 2,
        threeBranchDoc.lastIndexOf('INTO lv') + 5,
      ],
    );
  });

  it('resolves repeated same-named FOR/LET binders in one group and incomplete FOR GROUPS / LET', () => {
    // Two same-named LET/FOR binders in one ParenGroup exercise lookupGroupBinder binary search.
    const repeatedDoc = [
      'DATA(r) = VALUE string_table(',
      '  LET x = 1 x = x + 1 IN',
      '  ( |{ x }| )',
      ').',
    ].join('\n');
    const repeatedState = parsed(repeatedDoc);
    const firstX = repeatedDoc.indexOf('x = 1');
    const secondX = repeatedDoc.indexOf('x = x + 1');
    const rhsX = repeatedDoc.indexOf('x + 1');
    const bodyX = repeatedDoc.indexOf('{ x }') + 2;
    assert.equal(declarationOf(repeatedState, nameAt(repeatedState, rhsX)!)?.from, firstX);
    assert.equal(declarationOf(repeatedState, nameAt(repeatedState, bodyX)!)?.from, secondX);

    // Incomplete `FOR GROUPS g` (no `OF`) and incomplete `LET y = 1` (no `IN`) still declare their binders.
    const incompleteFor = 'DATA(a) = VALUE string_table( FOR GROUPS g ).';
    const incompleteForState = parsed(incompleteFor);
    const grpPos = incompleteFor.indexOf(' g ') + 1;
    assert.equal(
      declarationOf(incompleteForState, nameAt(incompleteForState, grpPos)!)?.from,
      grpPos,
    );

    const incompleteLet = 'DATA(b) = VALUE i( LET y = 1 ).';
    const incompleteLetState = parsed(incompleteLet);
    const letYPos = incompleteLet.indexOf(' y ') + 1;
    assert.equal(
      declarationOf(incompleteLetState, nameAt(incompleteLetState, letYPos)!)?.from,
      letYPos,
    );
  });
});

it('keeps classic SQL predicate columns separate from same-named ABAP operands', () => {
  for (const op of [
    '=',
    '<>',
    '!=',
    '<',
    '>',
    '<=',
    '>=',
    'EQ',
    'NE',
    'LT',
    'LE',
    'GT',
    'GE',
    'LIKE',
    'NOT LIKE',
  ]) {
    const source = `DATA amount TYPE i. SELECT SINGLE id FROM t INTO result WHERE amount ${op} amount.`;
    const state = parsed(source);
    assert.deepEqual(
      occurrences(state, nameAt(state, 5)!).map((n) => n.from),
      [5, source.lastIndexOf('amount')],
      source,
    );
  }
});

it('links dynamic SQL clause text to its declaration while leaving static names alone', () => {
  for (const query of [
    'SELECT SINGLE (part) FROM t INTO @result.',
    'SELECT FROM t FIELDS (part) INTO TABLE @rows.',
    'SELECT * FROM t JOIN (part) AS b ON t~id = b~id INTO TABLE @rows.',
    'SELECT * FROM t WHERE id = @x OR (part) INTO TABLE @rows.',
    'SELECT * FROM t WHERE NOT (part) INTO TABLE @rows.',
    'SELECT * FROM t ORDER BY (part) INTO TABLE @rows.',
    'SELECT id FROM t GROUP BY id HAVING (part) INTO TABLE @rows.',
    'UPDATE t SET (part) WHERE id = @x.',
    'INSERT (part) FROM @wa.',
    'MODIFY (part) FROM @wa.',
    'DELETE (part) FROM @wa.',
  ]) {
    const source = `DATA part TYPE string. SELECT SINGLE part FROM t INTO @x. ${query}`;
    const state = parsed(source);
    assert.deepEqual(
      occurrences(state, nameAt(state, 5)!).map((n) => n.from),
      [5, source.indexOf('(part)') + 1],
      query,
    );
  }
});

it('distinguishes database targets from local work areas and cursors', () => {
  for (const statement of [
    'INSERT rec FROM rec.',
    'MODIFY rec CLIENT SPECIFIED FROM rec.',
    'DELETE rec USING CLIENTS IN clients FROM rec.',
    'DELETE rec USING ALL CLIENTS FROM rec.',
    'UPDATE rec FROM rec.',
    'OPEN CURSOR rec FOR SELECT rec FROM rec.',
  ]) {
    const source = `DATA rec TYPE i. ${statement}`;
    const state = parsed(source);
    const operand = statement.startsWith('OPEN')
      ? source.indexOf('rec FOR')
      : source.lastIndexOf('rec');
    assert.deepEqual(
      occurrences(state, nameAt(state, 5)!).map((n) => n.from),
      [5, operand],
      statement,
    );
  }
});

it('resolves report declarations and keeps FORM parameters and statics local', () => {
  const report = [
    'PARAMETER p_flag TYPE i.',
    'TABLES mara.',
    'NODES spfli.',
    'FORM show TABLES rows STRUCTURE mara.',
    'STATICS counter TYPE i.',
  ].join('\n');
  for (const [name, target] of [
    ['p_flag', '1: p_flag TYPE i.'],
    ['mara', '2: mara.'],
    ['spfli', '3: spfli.'],
    ['rows', '4: rows STRUCTURE mara.'],
    ['counter', '5: counter TYPE i.'],
  ] as const) {
    assert.equal(declared(`${report}\nWRITE ${name}§.\nENDFORM.`), target, name);
  }
  for (const local of ['rows', 'counter'])
    assert.equal(declared(`${report}\nENDFORM.\nWRITE ${local}§.`), null, local);
});

it('resolves a class event and a REFERENCE parameter in its raising method', () => {
  const definition = [
    'CLASS lcl DEFINITION.',
    'PUBLIC SECTION.',
    'CLASS-EVENTS finished.',
    'EVENTS changed.',
    'METHODS run IMPORTING REFERENCE(payload) TYPE i.',
    'ENDCLASS.',
  ].join('\n');
  const body = `${definition}\nCLASS lcl IMPLEMENTATION.\nMETHOD run.\nWRITE payload.\nRAISE EVENT finished.\nENDMETHOD.\nENDCLASS.`;
  assert.equal(declared(mark(body, 'finished', 1)), '3: finished.');
  assert.equal(declared(mark(body, 'payload', 1)), '5: payload) TYPE i.');
});

it('keeps nested SQL comparison columns separate from local variables', () => {
  const doc = 'DATA qty TYPE i. SELECT matnr FROM mara WHERE ( ( qty ) ) = 1 INTO TABLE rows.';
  const state = parsed(doc);
  assert.deepEqual(
    occurrences(state, nameAt(state, 5)!).map((n) => n.from),
    [5],
  );
});

it('resolves dynamic conditions as data, also inside parentheses, and compared names as columns', () => {
  linked('DATA «qty» TYPE i. SELECT matnr FROM mara WHERE ( (‹qty›) ) INTO TABLE rows.');
  for (const rest of ['= 1', '+ 1 = 2', 'EQ 1', 'IS NOT NULL', 'IN ( 1, 2 )'])
    linked(`DATA «qty» TYPE i. SELECT matnr FROM mara WHERE ( ( qty ) ) ${rest} INTO TABLE rows.`);
});
it('restores database column context after the first chained query target', () => {
  const doc =
    'DATA mtart TYPE i. SELECT: matnr FROM mara UNION SELECT matnr FROM makt INTO TABLE @lt1, mtart FROM mara INTO TABLE @lt2.';
  const state = parsed(doc);
  assert.deepEqual(
    occurrences(state, nameAt(state, 5)!).map((n) => n.from),
    [5],
  );
});

it('separates dynamic projection names from SQL expressions and named operands', () => {
  for (const [query, local] of [
    ['SELECT (qty) FROM t INTO TABLE rows.', true],
    ['SELECT ( qty ) AS total FROM t INTO TABLE @rows.', false],
    ['SELECT ( qty + 1 ) AS total FROM t INTO TABLE @rows.', false],
    ['SELECT qty FROM t WHERE id = qty INTO TABLE rows.', true],
    ['SELECT id FROM t WHERE qty NOT BETWEEN 1 AND 2 INTO TABLE rows.', false],
    ['SELECT id FROM t HAVING COUNT( * ) > qty INTO TABLE rows.', true],
    ['INSERT INTO t VALUES qty.', true],
    ['SELECT id FROM t APPENDING TABLE qty.', true],
    ['SELECT id FROM t UP TO qty ROWS INTO TABLE rows.', true],
  ] as const) {
    const doc = `DATA qty TYPE i.\n${query}`;
    const state = parsed(doc);
    const node = nameAt(state, doc.lastIndexOf('qty') + 1);
    if (local) {
      assert.ok(node, query);
      assert.equal(declarationOf(state, node)?.from, doc.indexOf('qty'), query);
    } else assert.equal(node?.name, undefined, query);
  }
});

/** A method `m` of a class and of an interface it implements: parameters and where they are used. */
const sameMethod = (own: string, theirs: string, useOwn: string, useTheirs: string): string[] => [
  'INTERFACE lif.',
  `  METHODS m IMPORTING ${theirs} TYPE i.`,
  'ENDINTERFACE.',
  'CLASS lcl DEFINITION.',
  '  PUBLIC SECTION.',
  '    INTERFACES lif.',
  `    METHODS m IMPORTING ${own} TYPE string.`,
  'ENDCLASS.',
  'CLASS lcl IMPLEMENTATION.',
  `  METHOD m. WRITE ${useOwn}. ENDMETHOD.`,
  `  METHOD lif~m. WRITE ${useTheirs}. ENDMETHOD.`,
  'ENDCLASS.',
];

describe('a name that several declarations have', () => {
  it('means the first one in a namespace', () => {
    linked('DATA «foo» TYPE i.', 'DATA foo TYPE string.', 'WRITE ‹foo›.');
    linked(
      'CLASS «lcl» DEFINITION. ENDCLASS.',
      'CLASS ‹lcl› DEFINITION. ENDCLASS.',
      'DATA lo TYPE REF TO ‹lcl›.',
    );
  });

  it('means no parameter, attribute or FOR variable where a type stands', () => {
    const run = 'METHODS run IMPORTING foo TYPE i. DATA foo TYPE i.';
    linked('TYPES «foo» TYPE i.', ...inMethod(run, 'DATA bar TYPE ‹foo›.'));
    linked('TYPES «foo» TYPE i.', 'x = VALUE tt( FOR foo IN lt ( CONV ‹foo›( foo ) ) ).');
  });

  it('means no type of the class where data stands, and no attribute where a class does', () => {
    linked('DATA «foo» TYPE i.', ...inMethod('TYPES foo TYPE i.', '‹foo› = 1.'));
    linked(
      'CLASS «foo» DEFINITION. ENDCLASS.',
      ...inMethod('DATA foo TYPE i.', 'TRY. CATCH ‹foo›. ENDTRY.'),
    );
  });

  it('means the parameter of the method it is in, not of one that an interface names alike', () => {
    linked(...sameMethod('«p»', 'p', '‹p›', 'p'));
    linked(...sameMethod('p', '«p»', 'p', '‹p›'));
  });
});

describe('events by their name alone', () => {
  it('are raised in a static method only if they are static', () => {
    const raise = 'RAISE EVENT e EXPORTING';
    linked(
      ...inMethod('CLASS-METHODS run. EVENTS e EXPORTING VALUE(«p») TYPE i.', `${raise} p = 1.`),
    );
    linked(...inMethod('METHODS run. EVENTS e EXPORTING VALUE(«p») TYPE i.', `${raise} ‹p› = 1.`));
    linked(
      ...inMethod(
        'CLASS-METHODS run. CLASS-EVENTS e EXPORTING VALUE(«p») TYPE i.',
        `${raise} ‹p› = 1.`,
      ),
    );
  });
});

describe('aliases of what the document does not declare', () => {
  const cls = inMethod(
    'INTERFACES zif. ALIASES «a» FOR zif~a. CLASS-METHODS s.',
    'DATA x TYPE ‹a›.',
  );

  it('may be types, and are offered after a reference but not as static members', () => {
    linked(...cls);
    const doc = cls.join('\n').replaceAll(/[«»‹›]/gu, '');
    assert.deepEqual(labels(`${doc}\nlcl=>§`), ['s']);
    assert.deepEqual(labels(`${doc}\nDATA lo TYPE REF TO lcl.\nlo->§`), ['a', 's']);
  });
});

describe('aliases of data and types', () => {
  it('have the components of what they stand for', () => {
    linked(
      'INTERFACE lif.',
      '  TYPES: BEGIN OF ty, «comp» TYPE i, END OF ty.',
      '  DATA ms TYPE ty.',
      'ENDINTERFACE.',
      ...inMethod(
        'INTERFACES lif. ALIASES: ms FOR lif~ms, ty FOR lif~ty.',
        'DATA ls TYPE ty. ls-‹comp› = ms-‹comp›.',
      ),
    );
  });
});

/** Completion of an interface's members after an object whose class has the definition given. */
const implementing = (definition: string): string =>
  [
    'INTERFACE lif. METHODS m. ENDINTERFACE.',
    `CLASS lcl DEFINITION ${definition} ENDCLASS.`,
    'DATA lo TYPE REF TO lcl.',
    'lo->lif~§',
  ].join('\n');

describe('an interface a class may implement', () => {
  it('is one it lists, or any if it names something the document does not declare', () => {
    assert.equal(labels(implementing('. PUBLIC SECTION. METHODS run.')), null);
    assert.deepEqual(labels(implementing('. PUBLIC SECTION. INTERFACES lif.')), ['m']);
    assert.deepEqual(labels(implementing('. PUBLIC SECTION. INTERFACES zif.')), ['m']);
    assert.deepEqual(labels(implementing('INHERITING FROM zcl.')), ['m']);
  });

  it('is any after an object of unknown type', () => {
    linked('INTERFACE lif. METHODS «m». ENDINTERFACE.', '<fs>->lif~‹m›( ).');
  });
});

describe('what a block declares', () => {
  it('has positions from the start of the document for the code outside it', () => {
    const doc = 'WRITE 1.\nDATA: a TYPE i, b TYPE i.\nCLASS lcl DEFINITION.\nENDCLASS.';
    const state = parsed(doc);
    const { data, class: classes } = placeAt(syntaxTree(state), doc.length, state.doc).global
      .declared;
    const b = data.get('b')!;
    assert.deepEqual([b.at, b.from], [doc.indexOf('b TYPE'), doc.indexOf('.\nCLASS')]);
    const lcl = classes.get('lcl')!;
    assert.deepEqual([lcl.at, lcl.definition!.from], [doc.indexOf('lcl'), doc.indexOf('CLASS')]);
  });

  it('is not read again after an edit in another', () => {
    // Enough blocks for the parser to keep the trees of those after the edit.
    const forms = Array.from({ length: 40 }, (_, i) => `FORM f${i}.\n  DATA x.\nENDFORM.\n`);
    const before = parsed(forms.join(''));
    const after = before.update({ changes: { from: 9, insert: 'DATA w. ' } }).state;
    const [old, now] = [before, after].map((state) => {
      const tree = ensureSyntaxTree(state, state.doc.length, 1e4)!;
      const block = tree.topNode.lastChild!.prevSibling!;
      return [scopeOf(tree, block, state.doc), globalPart(block, state.doc)];
    });
    assert.ok(now![0] === old![0] && now![1] === old![1]);
  });
});

describe('components', () => {
  it('are none after a selector for members', () =>
    assert.equal(
      labels('DATA: BEGIN OF ls, BEGIN OF sub, a TYPE i, END OF sub, END OF ls.\nls-sub=>§'),
      null,
    ));

  it('are found in each INCLUDE of a structure, none in one of no structure', () => {
    const lines = [
      'TYPES: BEGIN OF ta, a TYPE i, END OF ta, BEGIN OF tb, «b» TYPE i, END OF tb.',
      'TYPES tr TYPE REF TO lcl.',
      'DATA BEGIN OF ls.',
      'INCLUDE TYPE tr.',
      'INCLUDE TYPE ta.',
      'INCLUDE TYPE tb.',
      'DATA END OF ls.',
      'ls-‹b› = 1.',
    ];
    linked(...lines);
    const doc = lines.join('\n').replaceAll(/[«»‹›]/gu, '');
    assert.deepEqual(labels(`${doc}\nls-§`), ['a', 'b']);
  });

  it('are those of data after TYPE too, in obsolete code', () => {
    linked('DATA: BEGIN OF ls, «comp» TYPE i, END OF ls.', 'DATA x TYPE ls-‹comp›.');
    linked('DATA: BEGIN OF «ls», comp TYPE i, END OF ‹ls›.', 'DATA x TYPE ‹ls›-comp.');
  });

  it('follow a chain of names after LIKE, HANDLE and CAST', () => {
    linked(
      ...inMethod(
        'DATA: BEGIN OF ms, «comp» TYPE i, END OF ms.',
        'DATA x LIKE me->ms. x-‹comp› = 1.',
      ),
    );
    linked(
      ...inMethod('CLASS-DATA «h» TYPE REF TO cl_abap_datadescr.', ''),
      'CREATE DATA r TYPE HANDLE lcl=>‹h›.',
    );
    linked(...inMethod('DATA «mv» TYPE i.', ''), 'CAST lcl( x )->‹mv› = 1.');
  });

  it('follow a -, not a =>', () => {
    const ls = 'DATA: BEGIN OF ls, a TYPE i, END OF ls.';
    assert.deepEqual(labels(`${ls}\nls-§`), ['a']);
    assert.equal(labels(`${ls}\nls=>§`), null);
  });
});

describe('friends', () => {
  it('are also the classes that inherit from a friend', () => {
    linked(
      'CLASS lcl DEFINITION FRIENDS lfriend.',
      '  PRIVATE SECTION.',
      '    DATA «secret» TYPE i.',
      'ENDCLASS.',
      'CLASS lfriend DEFINITION. ENDCLASS.',
      'CLASS lsub DEFINITION INHERITING FROM lfriend. ENDCLASS.',
      'CLASS lsub IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA lo TYPE REF TO lcl.',
      '    lo->‹secret› = 1.',
      '  ENDMETHOD.',
      'ENDCLASS.',
      'CLASS lother IMPLEMENTATION.',
      '  METHOD run.',
      '    DATA lo TYPE REF TO lcl.',
      '    lo->secret = 1.',
      '  ENDMETHOD.',
      'ENDCLASS.',
    );
  });
});

/** Completion after the last of `count` variables that a call on the one before each types. */
const chained = (count: number): string =>
  [
    'CLASS lcl DEFINITION.',
    '  PUBLIC SECTION.',
    '    METHODS next RETURNING VALUE(ro) TYPE REF TO lcl.',
    'ENDCLASS.',
    'DATA v0 TYPE REF TO lcl.',
    ...Array.from({ length: count }, (_, i) => `DATA(v${i + 1}) = v${i}->next( ).`),
    `v${count}->§`,
  ].join('\n');

describe('lookups that nest', () => {
  it('end before the call stack does', () => {
    assert.deepEqual(labels(chained(20)), ['next']);
    assert.equal(labels(chained(3000)), null);
  });
});
