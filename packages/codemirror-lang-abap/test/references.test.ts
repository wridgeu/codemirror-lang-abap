import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { goToAbapDeclaration } from 'codemirror-lang-abap';

import { declarationHover } from '../src/hover.ts';
import { nameAt } from '../src/references.ts';
import { at, inMethod, linked } from './marked.ts';

/** A class `name` that is created with one parameter. */
const created = (name: string, parameter: string): string[] => [
  `CLASS ${name} DEFINITION.`,
  '  PUBLIC SECTION.',
  `    METHODS constructor IMPORTING ${parameter} TYPE i.`,
  '    METHODS m IMPORTING p TYPE i.',
  'ENDCLASS.',
];

describe('names before = in a call', () => {
  const calls = [
    'lo->m( x = ‹x› ).',
    'lo->m( EXPORTING x = ‹x› ).',
    'y = NEW zcl( x = ‹x› ).',
    'y = VALUE #( x = ‹x› ).',
    'y = VALUE tt( ( x = ‹x› ) ( x = ‹x› ) ).',
    'y = NEW tt( ( x = ‹x› ) ).',
    'CALL METHOD lo->m EXPORTING x = ‹x›.',
    'CALL BADI lo->m EXPORTING x = ‹x›.',
    "CALL FUNCTION 'F' EXPORTING x = ‹x›.",
    'CREATE OBJECT lo EXPORTING x = ‹x›.',
    'CREATE OBJECT lo TYPE zcl EXPORTING x = ‹x›.',
    'RAISE EVENT e EXPORTING x = ‹x›.',
    'RAISE EXCEPTION TYPE zcx EXPORTING x = ‹x›.',
    'RAISE RESUMABLE EXCEPTION TYPE zcx EXPORTING x = ‹x›.',
    'RAISE SHORTDUMP TYPE zcx EXPORTING x = ‹x›.',
  ];
  for (const call of calls) it(`name no variable: ${call}`, () => linked('DATA «x» TYPE i.', call));

  const comparisons = [
    'IF ‹x› = 1.',
    'IF ( ‹x› = 1 ) OR ( ‹x› = 2 ).',
    'y = xsdbool( ‹x› = 1 ).',
    'y = COND #( WHEN ( ‹x› = 1 ) THEN 1 ).',
    'y = REDUCE i( INIT n = 0 FOR wa IN lt NEXT ‹x› = ‹x› + wa ).',
    // Not valid: parentheses in a call hold an expression.
    'lo->m( ( ‹x› = 1 ) ).',
    // Not finished: the name before the parentheses is missing.
    '( ‹x› = 1 ).',
  ];
  for (const comparison of comparisons)
    it(`are variables outside calls: ${comparison}`, () => linked('DATA «x» TYPE i.', comparison));

  it('are alike for the same unresolved call target, apart from other calls and variables', () => {
    linked('lo->m( ‹p› = 1 ).', 'CALL METHOD lo->m EXPORTING ‹p› = 2.', 'WRITE p.');
    linked('lo->m( ‹p› = 1 ).', 'CALL METHOD lo->n EXPORTING p = 2.', 'WRITE p.');
    linked('lo->m( p = 1 ).', 'WRITE ‹p›.', 'CLEAR ‹p›.');
  });

  it('are those of the constructor, or of the method called on what NEW gives', () => {
    linked(...created('lcl', '«p»'), 'NEW lcl( ‹p› = 1 )->m( p = 2 ).');
    linked(...inMethod('METHODS m IMPORTING «p» TYPE i.', 'NEW lcl( p = 1 )->m( ‹p› = 2 ).'));
  });

  it('are not the methods called there', () =>
    linked(
      ...inMethod('METHODS «m» IMPORTING m TYPE i.', '‹m›( m = ‹m›( 1 ) ). ‹m›( ‹m›( 1 )= 2 ).'),
    ));

  it('are the constructor’s where CREATE OBJECT gives no class, none if that is unknown', () => {
    linked(
      ...created('lcl', '«p»'),
      'DATA lo TYPE REF TO lcl.',
      'CREATE OBJECT lo EXPORTING ‹p› = 1.',
    );
    linked(...created('lcl', 'p'), 'DATA p TYPE i.', 'CREATE OBJECT lx EXPORTING ‹p› = 1.');
  });

  it('are components of a row in VALUE and NEW of a table type', () => {
    linked(
      'TYPES: BEGIN OF ty, «a» TYPE i, b TYPE i, END OF ty.',
      'TYPES tt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
      'DATA a TYPE i.',
      'x = VALUE tt( ( ‹a› = 1 b = a ) ( ‹a› = 2 ) ).',
      'y = NEW tt( ( ‹a› = 1 ) ).',
      'z = NEW ty( ‹a› = 1 ).',
      'w = VALUE ty( FOR wa IN lt WHERE ( a = 1 ) ( ‹a› = 2 ) ).',
    );
  });

  it('are parameters of the target of a chained statement they are in', () => {
    linked(
      ...created('lcl', '«p»'),
      ...created('lcl2', 'p'),
      'CREATE OBJECT: a TYPE lcl EXPORTING ‹p› = 1, b TYPE lcl2 EXPORTING p = 2.',
    );
    linked(
      ...created('lcl', 'p'),
      ...created('lcl2', '«p»'),
      'CREATE OBJECT: a TYPE lcl EXPORTING p = 1, b TYPE lcl2 EXPORTING ‹p› = 2.',
    );
  });
});

describe('names that start a condition', () => {
  const conditions = [
    'UNTIL ‹x› = 5',
    'WHILE ‹x› = 5',
    'UNTIL i > 9 OR ‹x› = 5',
    'UNTIL i > 1 AND ‹x› = 5',
    'UNTIL NOT ‹x› = 5',
    'UNTIL i > 1 EQUIV ‹x› = 5',
  ];
  for (const condition of conditions)
    it(`are no components of the value they are in: ${condition}`, () =>
      linked('DATA «x» TYPE i.', `y = VALUE tt( FOR i = 1 ${condition} ( x = ‹x› ) ).`));

  it('are host variables in a CASE inside an SQL function', () =>
    linked(
      'DATA «a» TYPE i.',
      'SELECT SUM( CASE WHEN @‹a› = 1 THEN 1 ELSE 0 END ) FROM t INTO @DATA(s).',
    ));
});

describe('a method called by its name alone', () => {
  it('is no variable of the name: x( ), but x(2) is offset and length', () => {
    linked(...inMethod('METHODS «x».', 'DATA x TYPE string. ‹x›( ). WRITE x(2).'));
    linked(...inMethod('METHODS x.', 'DATA «x» TYPE string. x( ). WRITE ‹x›(2).'));
  });

  it('is what follows CALL METHOD, not the object before it or an argument after it', () => {
    linked(...inMethod('METHODS «x».', 'DATA x TYPE i. CALL METHOD ‹x›. x = 1.'));
    linked(...inMethod('METHODS x.', 'DATA «x» TYPE REF TO lcl. CALL METHOD ‹x›->run.'));
    linked(...inMethod('METHODS x.', 'DATA «x» TYPE i. CALL METHOD run EXPORTING p = ‹x›.'));
  });

  it('is each target of a chained CALL METHOD', () => {
    linked(...inMethod('METHODS: «x», y.', 'DATA: x, y. CALL METHOD: ‹x›, y.'));
    linked(...inMethod('METHODS: x, «y».', 'DATA: x, y. CALL METHOD: x, ‹y›.'));
  });
});

describe('names by the keyword before them', () => {
  // A name in the namespace that a statement declares it in, with data of the same name.
  const uses: [declaration: string, use: string][] = [
    ['FORM «foo». ENDFORM.', 'PERFORM ‹foo›.'],
    [
      'FORM «foo». ENDFORM.',
      "CALL FUNCTION 'F' STARTING NEW TASK t PERFORMING ‹foo› ON END OF TASK.",
    ],
    ['CLASS «foo» DEFINITION DEFERRED.', 'CLASS ‹foo› DEFINITION DEFERRED.'],
    ['CLASS «foo» DEFINITION. ENDCLASS.', 'CLASS ‹foo› IMPLEMENTATION. ENDCLASS.'],
    ['CLASS «foo» DEFINITION. ENDCLASS.', '‹foo›=>run( ).'],
    ['CLASS «foo» DEFINITION. ENDCLASS.', 'TRY. CATCH zcx zcy ‹foo›. ENDTRY.'],
    ['CLASS «foo» DEFINITION. ENDCLASS.', 'TRY. CATCH BEFORE UNWIND ‹foo›. ENDTRY.'],
    [
      'CLASS «foo» DEFINITION. ENDCLASS.',
      'INTERFACE lif. METHODS m RAISING ‹foo› zcx. ENDINTERFACE.',
    ],
    [
      'CLASS «foo» DEFINITION. ENDCLASS.',
      'INTERFACE lif. METHODS m RAISING RESUMABLE(‹foo›). ENDINTERFACE.',
    ],
    [
      'CLASS «foo» DEFINITION. ENDCLASS.',
      'INTERFACE lif. METHODS m RAISING RESUMABLE(zcx) ‹foo›. ENDINTERFACE.',
    ],
    ['INTERFACE «foo» LOAD.', 'INTERFACE ‹foo› DEFERRED.'],
    ['INTERFACE «foo». ENDINTERFACE.', 'lo->‹foo›~m( ).'],
    ['INTERFACE «foo». ENDINTERFACE.', 'INTERFACE lif. INTERFACES ‹foo›. ENDINTERFACE.'],
    ['TYPES «foo» TYPE i.', 'TYPES bar TYPE STANDARD TABLE OF ‹foo› WITH EMPTY KEY.'],
    ['FUNCTION «foo». ENDFUNCTION.', 'FUNCTION ‹foo›. ENDFUNCTION.'],
    ['MODULE «foo» INPUT. ENDMODULE.', 'MODULE ‹foo› OUTPUT. ENDMODULE.'],
    // Not finished: TYPE starts the statement.
    ['TYPES «foo» TYPE i.', 'TYPE ‹foo›.'],
    // The grammar keeps a macro's body as its tokens, without statements.
    ['TYPES «foo» TYPE i.', 'DEFINE mac. DATA bar TYPE ‹foo›. END-OF-DEFINITION.'],
  ];
  for (const [declaration, use] of uses)
    it(`are no data: ${use}`, () => linked('DATA foo TYPE i.', declaration, use, 'WRITE foo.'));

  it('are data in each item of PERFORM ... USING:, not the FORM', () => {
    const form = 'FORM x USING p. ENDFORM.';
    linked('DATA «x» TYPE i.', form, 'PERFORM x USING: ‹x›, ‹x›.', 'PERFORM: x USING ‹x›, x.');
  });

  it('start a chain that MOVE EXACT moves, EXACT is no constructor there', () =>
    linked('TYPES lo TYPE i.', 'DATA «lo» TYPE REF TO lcl.', 'MOVE EXACT ‹lo›->get( ) TO b.'));
});

describe('names called like a built-in type or a keyword', () => {
  it('are data, methods and parameters where no type stands', () => {
    linked('DATA «string» TYPE string.', '‹string› = |{ ‹string› }|.', 'DATA b TYPE string.');
    linked(...inMethod('METHODS «string» RETURNING VALUE(r) TYPE string.', 'x = ‹string›( ).'));
    linked(...inMethod('METHODS run IMPORTING VALUE(«any») TYPE any.', 'x = ‹any›.'));
  });

  it('are types where the document declares them', () => {
    linked(
      'TYPES «s» TYPE c LENGTH 3.',
      'DATA a TYPE STANDARD TABLE OF ‹s›.',
      'b = CONV ‹s›( a ).',
    );
    linked('TYPES «event» TYPE string.', 'DATA event TYPE ‹event›.');
    linked('TYPES: BEGIN OF s, «a» TYPE i, END OF s.', 'x = VALUE s( ‹a› = 1 ).');
  });

  it('are no names where they are the built-in type', () => {
    const { state, pos } = at('DATA string TYPE §string.');
    assert.ok(nameAt(state, pos) === null);
  });
});

describe('names in unfinished code', () => {
  it('have no declaration where the statement breaks off', () => {
    for (const code of [
      'CALL METHOD§.',
      'RAISE EVENT x§ = 1.',
      'STRUCTURE x§.',
      'END OF ENUM e STRUCTURE§.',
    ]) {
      const { state, pos } = at(code);
      assert.equal(declarationHover(state, pos), null, code);
    }
  });

  it('are parameters of the call before them, not of the TYPE of a statement behind it', () => {
    // The call lacks its period, and the class of the exception may not be typed yet.
    for (const raise of ['RAISE EXCEPTION TYPE lcx.', 'RAISE EXCEPTION TYPE']) {
      const call = `CALL METHOD m EXPORTING ‹p› = 1\n${raise}`;
      linked(...created('lcx', 'p'), ...inMethod('METHODS m IMPORTING «p» TYPE i.', call));
    }
  });

  it('are data in an assignment below a statement that names nothing yet', () => {
    for (const start of ['CREATE OBJECT', 'RAISE EVENT'])
      linked('DATA «x» TYPE i.', start, '‹x› = 1.');
  });

  it('are those of inline declarations below a SELECT without its period, no columns', () =>
    linked('SELECT', 'DATA(«ls») = lt[ 1 ].', 'WRITE ‹ls›-a.'));
});

describe('members the document does not declare', () => {
  const objects = ['DATA la TYPE REF TO lcl_a.', 'DATA lb TYPE REF TO lcl_b.'];

  it('are alike where what stands before them is', () => {
    linked(...objects, 'la->‹x› = 1.', 'la->‹x› = 2.', 'lb->x = 3.');
    linked(
      'DATA: BEGIN OF ls,',
      '  BEGIN OF sub, a TYPE i, END OF sub,',
      '  BEGIN OF oth, a TYPE i, END OF oth,',
      'END OF ls.',
      'ls-sub-‹x› = ls-sub-‹x› + ls-oth-x.',
    );
    linked('la-‹x› = lb-‹x›.');
    linked('DATA: la TYPE mara, lb TYPE mara.', 'la-‹x› = lb-‹x›.');
  });

  it('are alike in an object of a class that has no such member', () =>
    linked(...inMethod('DATA a TYPE i.', 'me->‹x› = me->‹x› + me->a.')));

  it('are apart after another selector, and from a name alone', () => {
    linked('ls-‹x› = lo->x.', 'x = 1.');
    linked('ls-x = ‹x›.', 'lcl=>x = ‹x›.');
    linked('lt[]-‹x› = x.');
  });

  it('are told outside a class too: me and super give nothing there', () => {
    linked('me->‹x› = x.');
    linked('super->‹x›( ).');
  });
});

describe('goToAbapDeclaration', () => {
  it('dispatches a selection by the user', () => {
    const { state, pos } = at('DATA lv TYPE i.\nWRITE lv§.');
    let event: string | undefined;
    const target = { state: state.update({ selection: { anchor: pos } }).state };
    assert.ok(
      goToAbapDeclaration({
        ...target,
        dispatch: (tr) => {
          event = tr.isUserEvent('select') ? 'select' : 'other';
        },
      }),
    );
    assert.equal(event, 'select');
  });
});
