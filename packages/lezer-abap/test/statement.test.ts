import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { Input } from '@lezer/common';

import {
  type Chars,
  fold,
  isQuote,
  isSpace,
  isStart,
  isWord,
  lineEnd,
  operandEndsAt,
  pragmaEnd,
} from '../src/chars.ts';
import { parser } from '../src/index.ts';
import { NAME_KEYWORDS, readsAsKeyword } from '../src/keywords.ts';
import { isSelectLoop, isWithLoop, statementOutline } from '../src/statement.ts';

/** `text` as the input at its start. */
const stream = (text: string): Chars => ({
  peek: (i) => (i < 0 || i >= text.length ? -1 : text.charCodeAt(i)),
});

/** The outline of `text`, off the line start: a `*` there starts a comment. */
const outlineOf = (text: string) => statementOutline(stream(` ${text}`), 0);

it('distinguishes grouped and set queries from single aggregate rows', () => {
  for (const [loop, queries] of [
    [
      false,
      [
        'SINGLE * FROM tab INTO wa.',
        'DISTINCT COUNT( * ) FROM tab INTO n.',
        'FROM tab FIELDS sum( qty ) AS total INTO result.',
        'FROM tab AS a INNER JOIN other AS b ON a~id = b~id FIELDS MAX( a~qty ) INTO result.',
        'FROM tab FIELDS a, b INTO CORRESPONDING FIELDS OF TABLE rows.',
        'CAST( SUM( qty ) AS INT4 ) FROM tab INTO total.',
        'SUM( qty ) + 1 FROM tab INTO n.',
        'SUM( qty ) FROM tab HAVING COUNT( * ) > 1 INTO n.',
        'a FROM tab APPENDING TABLE rows.',
        'id FROM t INTO TABLE fields.',
        'id FROM t INTO TABLE where.',
        'id FROM t INTO TABLE where WHERE id = 1.',
        'id FROM t INTO TABLE where WHERE eq = 1.',
        'id FROM t INTO TABLE where ORDER BY id.',
        'id INTO TABLE from FROM t.',
        'package size FROM t INTO TABLE rows.',
        'package size weight FROM t INTO TABLE rows.',
        '* FROM t GROUP BY package size INTO TABLE rows.',
        '* FROM t INTO TABLE rows ORDER BY package size.',
        '* FROM t INTO TABLE rows ORDER BY a package size DESCENDING.',
        'a package size b FROM t INTO TABLE rows GROUP BY a package size b.',
        'a FROM t GROUP BY a package size HAVING a > 1 ORDER BY a INTO TABLE rows.',
        // The number or the columns are not typed yet.
        '* FROM t INTO TABLE rows PACKAGE SIZE.',
        'INTO TABLE rows FROM t.',
      ],
    ],
    [
      true,
      [
        'COUNT( * ) FROM tab GROUP BY key INTO n.',
        'FROM tab FIELDS COUNT( * ) GROUP BY id INTO n.',
        'SUM( qty ) OVER( PARTITION BY id ) FROM tab INTO n.',
        'a FROM tab INTO TABLE rows PACKAGE SIZE 10.',
        'a FROM tab INTO TABLE @DATA(rows) PACKAGE SIZE @( n + 1 ).',
        'a FROM tab PACKAGE SIZE 10 INTO TABLE rows.',
        'a INTO TABLE rows PACKAGE SIZE 10 FROM tab.',
        'a FROM tab PACKAGE SIZE 10 WHERE a = 1 APPENDING TABLE rows.',
        'a FROM tab PACKAGE SIZE 10 INTO TABLE rows ORDER BY a.',
        'a FROM tab ORDER BY a package size INTO TABLE rows PACKAGE SIZE 10.',
        'a FROM tab GROUP BY a ORDER BY a APPENDING TABLE rows PACKAGE SIZE 10.',
        'id FROM t INTO table.',
        'id FROM t INTO CORRESPONDING FIELDS OF table.',
        'id FROM t INTO CORRESPONDING FIELDS OF wa.',
        'id FROM t INTO TABLE where PACKAGE SIZE 10.',
        'COUNT( * ) FROM t INTO TABLE where PACKAGE SIZE 10.',
        'COUNT( * ) FROM tab UNION ALL SELECT COUNT( * ) FROM t2 INTO n.',
        'COUNT( * ) FROM tab UNION DISTINCT SELECT COUNT( * ) FROM t2 INTO n.',
        'COUNT( * ) FROM tab INTERSECT SELECT COUNT( * ) FROM t2 INTO n.',
        'COUNT( * ) FROM tab EXCEPT SELECT COUNT( * ) FROM t2 INTO n.',
        'FROM tab FIELDS matnr, qty INTO wa.',
      ],
    ],
  ] as const) {
    for (const query of queries) {
      assert.equal(isSelectLoop(outlineOf(query)), loop, query);
      for (const cte of ['+src', '+select', '+select( col )']) {
        const withQuery = `${cte} AS ( SELECT id FROM t ) SELECT ${query}`;
        assert.equal(isWithLoop(outlineOf(withQuery)), loop, withQuery);
      }
    }
  }
});

it('keeps an unfinished APPENDING TABLE target out of SELECT loops', () => {
  for (const prefix of ['APPENDING TABLE', 'APPENDING CORRESPONDING FIELDS OF TABLE']) {
    const source = `SELECT id FROM t ${prefix}`;
    assert.equal(parser.parse(source).topNode.firstChild?.name, 'Statement', source);
  }
});

it('tells the characters of names, blanks and quotes apart', () => {
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const digits = '0123456789';
  const starts = `${letters}_%$`;
  const words = starts + digits;
  for (let code = -1; code <= 128; code++) {
    const ch = String.fromCharCode(code);
    assert.equal(isWord(code), words.includes(ch), ch);
    assert.equal(isStart(code), starts.includes(ch), ch);
    assert.equal(isSpace(code), ' \t\n\r'.includes(ch), ch);
    assert.equal(isQuote(code), ["'", '`', '|'].includes(ch), ch);
    assert.equal(fold(code), code < 0 ? -1 : ch.toLowerCase().charCodeAt(0), ch);
  }
});

it('ends a line at its break or the end of the input', () => {
  const input = stream('abc\ndef');
  assert.equal(lineEnd(input, 0), 3);
  assert.equal(lineEnd(input, 4), 7);
});

it('distinguishes a dereference from multiplication and SQL wildcards', () => {
  for (const [source, expected] of [
    ['ref->*', true],
    ['a *', false],
    ['a>*', false],
    ['a- *', false],
    ['*', false],
  ] as const) {
    assert.equal(operandEndsAt(stream(source), source.length - 1), expected, source);
  }
});

it('reads a pragma: `##`, a name of letters, digits and `_`, and arguments on its line', () => {
  for (const [text, length] of [
    ['##NO_TEXT.', 9],
    ['##a1_B%c', 6],
    ['##foo[a] x', 8],
    ['##foo[a][b c] [d]', 13],
    ['##foo[]', 7],
    // An argument without its `]` on the line is none.
    ['##foo[a', 5],
    ['##foo[a\nb]', 5],
    ['##foo[a][b\n]', 8],
    ['##', 0],
    ['## a', 0],
    ['##%foo', 0],
    ['#foo', 0],
    ['x##foo', 0],
  ] as const) {
    assert.equal(pragmaEnd(stream(text), 0), length, text);
  }
});

it('opens no SQL expression at CASE in a literal or comment', () => {
  for (const opaque of ["'abc case foo'", '`abc case foo`', '|abc case foo|', '"abc case foo']) {
    const tree = parser.parse(`write ${opaque}\nCASE x.\nENDCASE.`);
    assert.equal(tree.topNode.lastChild?.name, 'CaseBlock', opaque);
  }
});

it('ends an unfinished query at the end of the input', () => {
  assert.equal(outlineOf('select abc from /abc/tab'), ' select abc from /abc/tab ');
});

it('stops in a statement that never ends, also inside a word, literal or template', () => {
  for (const start of ['', "'", '"', '|', '|{ ', '( ']) {
    const text = `select ${start}${'a'.repeat(100_000)}`;
    let furthest = 0;
    const input: Chars = {
      peek(i) {
        furthest = Math.max(furthest, i);
        return stream(text).peek(i);
      },
    };
    assert.equal(statementOutline(input, 0), '', start);
    assert.ok(furthest < 10_000, `read up to ${furthest} after ${start}`);
  }
});

it('classifies a query longer than those in real code (up to 4,184 characters)', () => {
  const columns = Array.from({ length: 500 }, (_, i) => `column_${i}`).join(', ');
  const query = `SELECT ${columns} FROM t INTO @s.`;
  assert.ok(query.length > 5000);
  assert.equal(parser.parse(`${query}\nENDSELECT.`).topNode.firstChild?.name, 'SelectBlock');
});

/** The chunks a parse of `text` fetches, 64 characters each. */
function lineChunks(text: string) {
  let calls = 0;
  const input: Input = {
    length: text.length,
    lineChunks: false,
    chunk(from) {
      calls++;
      return text.slice(from, from + 64);
    },
    read: (from, to) => text.slice(from, to),
  };
  parser.parse(input);
  return calls;
}

const statements = (n: number) => lineChunks('APPEND INITIAL LINE TO t. '.repeat(n));
const template = (n: number) =>
  lineChunks(`x = |${'{ COND i( WHEN others = 1 THEN 1 ELSE 0 ) }'.repeat(n)}|.`);

it('reads a line of statements once, not from the line start for each', () => {
  // Twice the statements fetch twice the chunks; reading back to the line start fetched four times.
  const ratio = statements(800) / statements(400);
  assert.ok(ratio < 2.5, `${ratio.toFixed(2)}x the chunks`);
});

it('reads a template on one line once, not from its `|` for each keyword in it', () => {
  const ratio = template(400) / template(200);
  assert.ok(ratio < 2.5, `${ratio.toFixed(2)}x the chunks`);
});

it('keeps CALL and METHOD on the next line one statement, reading the line before as code', () => {
  const call = 'Program(Statement(Keyword,Keyword,Identifier,"."))';
  const commented = 'Statement(Keyword,LineComment,Keyword,Identifier,".")';
  assert.equal(parser.parse('CALL\nMETHOD foo.').toString(), call);
  // An escaped `|` in a template before CALL, and long comments between the two words.
  const cases = {
    'x = |a\\||. CALL "foo\nMETHOD foo.': `Program(Statement(Identifier,Operator,StringTemplate(TemplateEscape),"."),${commented})`,
    [`CALL "${'a'.repeat(600)}\nMETHOD foo.`]: `Program(${commented})`,
    [`CALL\n*${'a'.repeat(600)}\nMETHOD foo.`]: `Program(${commented})`,
    // A `}` or `|` in a pragma argument is no template syntax: the comment after it stays one.
    'x = y ##P[}]. CALL "note\nMETHOD foo.': `Program(Statement(Identifier,Operator,Identifier,Pragma,"."),${commented})`,
    'x = y ##P[}]. CALL "note\r\nMETHOD foo.': `Program(Statement(Identifier,Operator,Identifier,Pragma,"."),${commented})`,
    'x = y ##P[|]. CALL "note\nMETHOD foo.': `Program(Statement(Identifier,Operator,Identifier,Pragma,"."),${commented})`,
    // Pragmas ending the line stand between CALL and METHOD as comments do.
    'CALL ##NEEDED\nMETHOD foo.': 'Program(Statement(Keyword,Pragma,Keyword,Identifier,"."))',
    'CALL ##A[x] ##B\r\n##C\nMETHOD foo.':
      'Program(Statement(Keyword,Pragma,Pragma,Pragma,Keyword,Identifier,"."))',
  };
  for (const [text, tree] of Object.entries(cases))
    assert.equal(parser.parse(text).toString(), tree);
});

it('recognizes one- and two-digit function key events as complete words', () => {
  for (const name of ['PF1', 'pf13']) {
    assert.equal(parser.parse(`AT ${name}.`).topNode.firstChild?.name, 'EventBlock', name);
  }
  for (const name of ['PF', 'PF123', 'zpf1', 'pf1x']) {
    assert.equal(parser.parse(`AT ${name}.`).topNode.firstChild?.name, 'Statement', name);
  }
});

it('classifies keywords, block words, and event words via readsAsKeyword', () => {
  assert.equal(readsAsKeyword('data'), true);
  assert.equal(readsAsKeyword('endif'), true);
  assert.equal(readsAsKeyword('initialization'), true);
  assert.equal(readsAsKeyword('lv_not_a_keyword'), false);
  assert.equal(readsAsKeyword('ifblock'), false);
  assert.equal(readsAsKeyword('catch-system-exceptions'), false);
});

it('recognizes SQL additions following ORDER BY PRIMARY KEY', () => {
  const prefix = 'SELECT * FROM mara ORDER BY PRIMARY KEY ';
  for (const tail of ['UP TO 1 ROWS', 'OFFSET 1', 'BYPASSING BUFFER']) {
    const tree = parser.parse(`${prefix}${tail} INTO TABLE lt.`);
    assert.equal(tree.resolve(prefix.length, 1).name, 'Keyword', tail);
  }
});

it('excludes CRLF from template escapes and unclosed strings', () => {
  const escaped = parser.parse('x = |abc\\\r\n');
  assert.ok(!escaped.toString().includes('TemplateEscape'));
  const source = "x = 'abc\r\n";
  assert.equal(parser.parse(source).resolve(6).to, source.indexOf('\r'));
});

it('outlines a statement', () => {
  for (const [text, outline] of [
    [
      "a + b * c < d - 2, t~x, @host, ( f ), 'x.y', `abc`. WRITE x.",
      " a + b * c < d - 2 , t~x , @host , () , ' , ' ",
    ],
    [
      'a, SUM( b ), -max( c ) FROM t INTO TABLE @DATA(lt).',
      ' a , (agg) () , (agg) () from t into table @data () ',
    ],
    // Of what is in brackets only aggregate and window functions count, and none of a subquery's.
    ['a( sum( b ) over( c ) ) FROM t', ' a () (agg) (over) from t '],
    ['( SELECT sum( a ) FROM t ) sum( b )', ' () (agg) () '],
    ['( a ( SELECT max( a ) FROM t ) min( b ) )', ' () (agg) '],
    ['@( sum( a ) ) @lt[ count( b ) ] x', ' @ () @lt () x '],
    ['a = @( x ) + ( max( b ) )', ' a = @ () + () (agg) '],
    // Comments and pragmas are left out, and so is the colon of a chain.
    [': a " b. c\n* d. e\n ##NEEDED[f.] g . h', ' a g '],
    ['a ) b', ' a b '],
  ] as const) {
    assert.equal(outlineOf(text), outline, text);
  }
});

/** The names of the nodes `text` consists of. */
const topNodes = (text: string) => {
  const names: string[] = [];
  for (let node = parser.parse(text).topNode.firstChild; node; node = node.nextSibling) {
    names.push(node.name);
  }
  return names;
};

it('keeps line-leading CASE in SQL and starts a new block after ordinary ABAP', () => {
  const block = 'CASE a.\nENDCASE.';
  for (const head of [
    'WITH +cte AS ( SELECT id FROM t )',
    'OPEN CURSOR cur FOR SELECT',
    'UPDATE t SET x =',
    'MODIFY t',
    'INSERT t',
    'DELETE FROM t WHERE',
    'MERGE INTO t',
    'SELECT',
  ]) {
    assert.deepEqual(topNodes(`${head}\nCASE a`), ['Statement'], head);
    assert.deepEqual(topNodes(`${head}.\n${block}`), ['Statement', 'CaseBlock'], head);
  }
  for (const head of [
    'TRANSLATE text TO LOWER CASE',
    'FIND pattern IN text RESPECTING CASE',
    'WRITE x',
  ]) {
    assert.deepEqual(topNodes(`${head}\n${block}`), ['Statement', 'CaseBlock'], head);
  }
});

it('finds the aggregate list after JOIN predicates containing contextual column names', () => {
  const predicates = [
    'a~id = fields',
    'fields = b~id',
    'a~id = b~id AND fields = 1',
    'NOT fields = 0',
    'a~id = b~id OR NOT fields = 1',
    'a~id = CASE WHEN b~id = 1 THEN offset ELSE 0 END',
    'a~id = CASE - b~id WHEN + 1 THEN offset ELSE 0 END',
    ...['+', '-', '*', '/', '&&'].map(
      (op) => `a~id = CASE b~id ${op} 2 WHEN 1 THEN offset ELSE 0 END`,
    ),
    ...['=', '<', '>', '<>', '<=', '>=', 'EQ', 'NE', 'GT', 'LT', 'GE', 'LE', 'LIKE'].map(
      (op) => `a~id ${op} offset`,
    ),
  ];
  for (const predicate of predicates) {
    const source = `FROM tab AS a INNER JOIN other AS b ON ${predicate} FIELDS`;
    for (const [expr, loop] of [
      ['MAX( a~price )', false],
      ['a~price', true],
    ] as const) {
      const query = `${source} ${expr} INTO wa.`;
      assert.equal(isSelectLoop(outlineOf(query)), loop, query);
    }
  }
});

it('tells a structure called `table` from an internal table before SQL clauses', () => {
  for (const clause of [
    'FROM t',
    'WHERE a = 1',
    'HAVING a = 1',
    'GROUP BY a',
    'ORDER BY a',
    'UP TO 5 ROWS',
    'OFFSET 5',
    'FOR ALL ENTRIES IN lt WHERE a = lt-a',
    'CLIENT SPECIFIED',
    'USING CLIENT c',
    'BYPASSING BUFFER',
    'BYPASSING BUFFER ORDER BY a',
    'CONNECTION con',
    'PRIVILEGED ACCESS',
    "%_HINTS ORACLE 'x'",
    'UNION SELECT a FROM u',
    'INTERSECT SELECT a FROM u',
    'EXCEPT SELECT a FROM u',
  ]) {
    const intoStructure = `* FROM t INTO table ${clause}.`;
    assert.equal(isSelectLoop(outlineOf(intoStructure)), true, intoStructure);
    // An internal table called `where`.
    const intoTable = `* FROM t INTO TABLE where ${clause}.`;
    assert.equal(isSelectLoop(outlineOf(intoTable)), false, intoTable);
  }
  for (const target of [
    'order WHERE a = 1',
    'group WHERE a = 1',
    'up WHERE a = 1',
    'for WHERE a = 1',
    'options BYPASSING BUFFER',
    'where OPTIONS PRIVILEGED ACCESS',
  ]) {
    const query = `* FROM t INTO TABLE ${target}.`;
    assert.equal(isSelectLoop(outlineOf(query)), false, query);
  }
});

it('recovers the next procedure outside unfinished nested control blocks', () => {
  const prefix = 'METHOD broken. IF x. LOOP AT t INTO wa.\n';
  for (const [block, name] of [
    ['FORM f. ENDFORM.', 'FormBlock'],
    ['FUNCTION f. ENDFUNCTION.', 'FunctionBlock'],
    ['MODULE m OUTPUT. ENDMODULE.', 'ModuleBlock'],
    ['INTERFACE lif. ENDINTERFACE.', 'InterfaceBlock'],
    ['CLASS lcl DEFINITION. ENDCLASS.', 'ClassBlock'],
    [
      'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.\nSELECT 1;\nENDMETHOD.',
      'MethodBlock',
    ],
  ] as const) {
    const tree = parser.parse(prefix + block);
    const recovered = tree.topNode.lastChild;
    assert.equal(recovered?.name, name, block);
    assert.equal(recovered?.from, prefix.length, block);
    assert.equal(recovered?.prevSibling?.name, 'MethodBlock', block);
    assert.ok(!recovered?.toString().includes('⚠'), block);
  }
});

it('distinguishes SQL quantifiers from identifiers after comparisons', () => {
  const condition = 'IF flag = abap_true. ENDIF.';
  assert.equal(
    parser.parse(condition).resolve(condition.indexOf('abap_true'), 1).name,
    'BuiltinConstant',
  );
  const declaration = 'FIELD-SYMBOLS <x> TYPE any.';
  assert.equal(parser.parse(declaration).resolve(declaration.indexOf('any'), 1).name, 'TypeName');
  for (const word of ['ALL', 'ANY', 'SOME']) {
    const prefix = 'SELECT id FROM t WHERE id > ';
    for (const [suffix, role] of [
      [' ( SELECT id FROM u )', 'Keyword'],
      ['', 'Identifier'],
    ] as const) {
      const source = `${prefix}${word}${suffix} INTO TABLE rows.`;
      assert.equal(parser.parse(source).resolve(prefix.length, 1).name, role, source);
    }
  }
});

it('keeps additions distinct from contextual names in lists', () => {
  for (const [role, examples] of [
    [
      'Keyword',
      [
        'SELECT §SINGLE id FROM t INTO wa.',
        'SELECT SINGLE §CAST( id AS CHAR ) FROM t INTO wa.',
        'SELECT DISTINCT §CAST( id AS CHAR ) FROM t INTO TABLE rows.',
        'SELECT FROM t FIELDS §CAST( id AS CHAR ) INTO TABLE rows.',
        'SELECT * FROM t ORDER BY §PRIMARY KEY INTO TABLE rows.',
        'DELETE ADJACENT DUPLICATES FROM rows COMPARING §ALL FIELDS.',
        'METHODS run IMPORTING §VALUE(id) TYPE i.',
        'CALL TRANSFORMATION id RESULT §XML text.',
        'MODIFY ENTITIES OF root REPORTED reported §FAILED failed.',
        'MODIFY ENTITIES OF root MAPPED mapped §REPORTED reported.',
      ],
    ],
    [
      'Identifier',
      [
        'SORT rows BY path §name.',
        'SORT rows BY path " comment.\n §name.',
        'SELECT id, §name FROM t INTO TABLE rows.',
        'SELECT SINGLE id, §name FROM t INTO wa.',
        'SELECT DISTINCT id, §name FROM t INTO TABLE rows.',
        'SELECT FROM t FIELDS id, §name INTO TABLE rows.',
        'SELECT * FROM t ORDER BY id, §name INTO TABLE rows.',
        'CALL TRANSFORMATION §id SOURCE foo = bar.',
        'READ TABLE rows WITH KEY §type = 1 INTO wa.',
        'DELETE ADJACENT DUPLICATES FROM rows COMPARING path §name.',
      ],
    ],
  ] as const) {
    for (const marked of examples) {
      const tree = parser.parse(marked.replace('§', ''));
      assert.equal(tree.resolve(marked.indexOf('§'), 1).name, role, marked);
    }
  }
});

it('reads every keyword that real code uses as a name as one in a list of names', () => {
  // Lists that a type or an index can follow: between two names the word goes on the statement.
  const goesOn: Record<string, RegExp> = {
    type: / KEY /u,
    index: / (?:COMPARING|TRANSPORTING) /u,
  };
  for (const [start, end] of [
    ['SORT lt BY ', '.'],
    ['SELECT ', ' FROM t INTO TABLE lt.'],
    ['SELECT a FROM t INTO TABLE lt GROUP BY ', ' ORDER BY a.'],
    ['DATA lt TYPE SORTED TABLE OF ty WITH UNIQUE KEY ', '.'],
    ['DATA lt TYPE TABLE OF ty WITH NON-UNIQUE SORTED KEY k COMPONENTS ', ' READ-ONLY.'],
    ['DELETE ADJACENT DUPLICATES FROM lt COMPARING ', '.'],
    ['MODIFY lt FROM ls TRANSPORTING ', ' WHERE a = 1.'],
    ['ASSERT ID g FIELDS ', ' CONDITION a = 1.'],
  ] as const) {
    for (const word of NAME_KEYWORDS) {
      const around = [
        ['', ' b'],
        ['a ', ''],
      ];
      if (!goesOn[word]?.test(start)) around.push(['a ', ' b']);
      for (const [before, after] of around) {
        const list = `${start}${before}`;
        const source = `${list}${word}${after}${end}`;
        assert.equal(parser.parse(source).resolve(list.length, 1).name, 'Identifier', source);
      }
    }
  }
});

it('reads adjacent parentheses as functional calls even for SQL quantifiers', () => {
  for (const word of ['any', 'all', 'some']) {
    for (const source of [
      `${word}( ).`,
      `IF ${word}( ) = 1. ENDIF.`,
      `WRITE ${word}( ).`,
      `foo( ${word}( ) ).`,
      `x = ${word}( ).`,
      `IF x = ${word}( a ). ENDIF.`,
      `x = |{ ${word}( ) }|.`,
    ]) {
      assert.equal(
        parser.parse(source).resolve(source.indexOf(word), 1).name,
        'Identifier',
        source,
      );
    }
  }
});
it('ends comparison operators before an adjacent field symbol', () => {
  for (const op of ['=', '<', '>', '<=', '>=', '<>', '!=']) {
    const tree = parser.parse(`a${op}<fs>.`);
    assert.equal(tree.resolve(1 + op.length, 1).name, 'FieldSymbol', op);
    assert.equal(tree.resolve(1, 1).to, 1 + op.length, op);
  }
});
it('recognizes escaped namespace prefixes in class and AMDP headers', () => {
  const cls = 'CLASS !/ns/data DEFINITION. ENDCLASS.';
  assert.equal(parser.parse(cls).topNode.firstChild?.name, 'ClassBlock');
  const src =
    'METHOD !/ns/if~!/ns/run BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.\nSELECT 1;\nENDMETHOD.';
  const tree = parser.parse(src);
  assert.equal(tree.resolve(src.indexOf('SELECT'), 1).name, 'SqlScript');
  assert.equal(tree.resolve(src.indexOf('~'), 1).name, 'InterfaceSelector');
  const method = tree.resolve(src.indexOf('/ns/run'), 1);
  assert.equal(src.slice(method.from, method.to), '/ns/run');
});
it('ends unfinished procedure enhancements before a new method', () => {
  for (const header of ['FORM f.', 'MODULE m OUTPUT.', 'FUNCTION f.']) {
    const tree = parser.parse(`${header} ENHANCEMENT 1 zenh. WRITE 1. METHOD m. ENDMETHOD.`);
    assert.equal(tree.topNode.lastChild?.name, 'MethodBlock', header);
  }
});

it('keeps selectors separate from escaped component and method names', () => {
  for (const [selector, role] of [
    ['=>', 'StaticSelector'],
    ['-', 'StructureSelector'],
    ['~', 'InterfaceSelector'],
    ['->', 'InstanceSelector'],
  ] as const) {
    for (const name of ['run', '/ns/run']) {
      const src = `x = obj${selector}!${name}.`;
      const tree = parser.parse(src);
      assert.equal(tree.resolve(src.indexOf(selector), 1).name, role, src);
      const target = tree.resolve(src.indexOf('!') + 1, 1);
      assert.equal(target.name, 'Identifier', src);
      assert.equal(src.slice(target.from, target.to), name, src);
    }
  }
});

it('goes on behind literals and templates, and ends where they leave the statement open', () => {
  for (const literal of [
    "'a'' FROM fake ''b'",
    '`a`` FROM fake ``b`',
    '|a{ |nested| }b|',
    String.raw`|a\| FROM fake|`,
    "|{ '}' }|",
    '|{ a " } |\n }|',
    "'unfinished\n",
    '|unfinished\\\n',
  ]) {
    assert.equal(outlineOf(`${literal} FROM real.`), " ' from real ", literal);
  }
  // A period ends the statement whatever is open.
  for (const source of ["'unfinished", '|unfinished', '|{ x', '|{ x. }| FROM fake.']) {
    assert.equal(outlineOf(source), " ' ", source);
  }
});

it('distinguishes declaration lengths from built-in calls at punctuation boundaries', () => {
  for (const [doc, expected] of [
    ['DATA sign(10).', 'Identifier'],
    ['DATA: sign(9), abs(10).', 'Identifier'],
    ['DATA sign(10) " length\n TYPE c.', 'Identifier'],
    ['DATA sign(1) LIKE foo.', 'Identifier'],
    ['DATA sign(1) VALUE 1.', 'Identifier'],
    ['x = sign( n ).', 'BuiltinFunction'],
    ['x = sign( abs( n ) ).', 'BuiltinFunction'],
  ] as const) {
    assert.equal(parser.parse(doc).resolve(doc.indexOf('sign'), 1).name, expected, doc);
  }
});
