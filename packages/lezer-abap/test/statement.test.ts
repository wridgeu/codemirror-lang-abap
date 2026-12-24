import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { Input } from '@lezer/common';

import {
  argumentEnd,
  operandEndsAt,
  pragmaEnd,
  fold,
  isWord,
  isStart,
  isSpace,
  isQuote,
  isPragmaName,
  lineBreakBefore,
  lineEnd,
} from '../src/chars.ts';
import { parser } from '../src/index.ts';
import { readsAsKeyword } from '../src/keywords.ts';
import { inSqlCase, isSelectLoop, isWithLoop, statementItems } from '../src/statement.ts';

function stream(text: string, pos = 0) {
  return {
    pos,
    peek(offset: number) {
      const i = this.pos + offset;
      return i < 0 || i >= text.length ? -1 : text.charCodeAt(i);
    },
  };
}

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
        'a FROM tab APPENDING TABLE rows.',
        'id FROM t INTO TABLE fields.',
        'id FROM t INTO TABLE where.',
        'id FROM t INTO TABLE where WHERE id = 1.',
        'id FROM t INTO TABLE where WHERE eq = 1.',
        'id FROM t INTO TABLE where ORDER BY id.',
        'id INTO TABLE from FROM t.',
      ],
    ],
    [
      true,
      [
        'COUNT( * ) FROM tab GROUP BY key INTO n.',
        'FROM tab FIELDS COUNT( * ) GROUP BY id INTO n.',
        'SUM( qty ) OVER( PARTITION BY id ) FROM tab INTO n.',
        'a FROM tab INTO TABLE rows PACKAGE SIZE 10.',
        'id FROM t INTO table WHERE where = 1.',
        'id FROM t INTO table.',
        'id FROM t INTO CORRESPONDING FIELDS OF table.',
        'id FROM t INTO CORRESPONDING FIELDS OF wa.',
        'id FROM t INTO table WHERE where = -1.',
        'id FROM t INTO table WHERE where BETWEEN 1 AND 2.',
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
      assert.equal(isSelectLoop(statementItems(stream(query), 0)), loop, query);
      for (const cte of ['+src', '+select', '+select( col )']) {
        const withQuery = `${cte} AS ( SELECT id FROM t ) SELECT ${query}`;
        assert.equal(isWithLoop(statementItems(stream(withQuery), 0)), loop, withQuery);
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

it('keeps ABAP identifier and pragma character classes separate', () => {
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const digits = '0123456789';
  const starts = `${letters}_%$`;
  const words = starts + digits;
  const pragmas = `${letters + digits}_`;
  for (let code = -1; code <= 128; code++) {
    const ch = String.fromCharCode(code);
    assert.equal(isWord(code), words.includes(ch), ch);
    assert.equal(isStart(code), starts.includes(ch), ch);
    assert.equal(isPragmaName(code), pragmas.includes(ch), ch);
    assert.equal(isSpace(code), ' \t\n\r'.includes(ch), ch);
    assert.equal(isQuote(code), ["'", '`', '|'].includes(ch), ch);
    assert.equal(fold(code), code < 0 ? -1 : ch.toLowerCase().charCodeAt(0), ch);
  }
});

it('bounds line scans at newlines, end of input and explicit limits', () => {
  const input = stream('abc\ndef');
  assert.equal(lineEnd(input, 0, 2), 2);
  assert.equal(lineEnd(input, 0, 7), 3);
  assert.equal(lineEnd(input, 4, 20), 7);
  assert.equal(lineBreakBefore(input, 7, 0), 3);
  assert.equal(lineBreakBefore(input, 7, 4), 4);
  input.pos = 2;
  assert.equal(lineBreakBefore(input, 0, -10), -3);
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

it('distinguishes an unfinished pragma name from a bare double hash', () => {
  const input = stream('##foo[a]');
  assert.equal(pragmaEnd(input, 0, 2), 2);
  assert.equal(pragmaEnd(input, 0, 8), 8);
  assert.equal(pragmaEnd(stream('## '), 0, 3), 0);
  for (const name of ['#foo', 'x#foo', '##%foo', '##$foo'])
    assert.equal(pragmaEnd(stream(name), 0, name.length), 0, name);
  assert.equal(argumentEnd(input, 5, 5), 5);
});

it('keeps pragma argument boundaries relative to the moving input position', () => {
  const text = '[a] [b[c\n[d]';
  let reads = 0;
  const input = {
    pos: 4,
    peek(i: number) {
      reads++;
      return text.charCodeAt(this.pos + i) || -1;
    },
  };
  assert.equal(argumentEnd(input, 0, 8), 0);
  reads = 0;
  assert.equal(argumentEnd(input, 0, 4), 4);
  assert.equal(reads, 1);
  input.pos = 0;
  assert.equal(argumentEnd(input, 0, 10), 3);
  assert.equal(argumentEnd(input, 6, 9), 6);
  input.pos = 9;
  assert.equal(argumentEnd(input, 0, 3), 3);
});

it('keeps a failed pragma scan local to its line and respects the lookahead bound', () => {
  const input = stream('[ok] ##a[bad\n[next]');
  assert.equal(argumentEnd(input, 8, 19), 8);
  assert.equal(argumentEnd(input, 0, 19), 4);
  assert.equal(argumentEnd(input, 5, 19), 5);
  input.pos = 11;
  assert.equal(argumentEnd(input, 2, 8), 8);
  const bounded = {
    peek(offset: number) {
      assert.ok(offset < 2, 'read past the scan limit');
      return input.peek(offset);
    },
  };
  assert.equal(argumentEnd(bounded, 2, 2), 2);
});

it('restarts a scan cut inside opaque text so CASE there opens no expression', () => {
  for (const opaque of ["'abc case foo'", '`abc case foo`', '|abc case foo|', '"abc case foo\n']) {
    const text = `write ${opaque} x`;
    const input = stream(text);
    input.pos = text.indexOf('case');
    assert.equal(inSqlCase(input), false);
    input.pos = text.length;
    assert.equal(inSqlCase(input), false);
  }
});

it('resumes inside a statement and discards its SQL context at the period', () => {
  const text = 'select x from t. write x';
  const input = stream(text);
  input.pos = text.indexOf('x');
  assert.equal(inSqlCase(input), true);
  input.pos = text.indexOf('from');
  assert.equal(inSqlCase(input), true);
  input.pos = text.length;
  assert.equal(inSqlCase(input), false);
});

it('ends an unfinished query at EOF after a namespaced table', () => {
  const items = statementItems(stream('select abc from /abc/tab'), 0);
  assert.equal(items.truncated, false);
  assert.equal(items.at(-1), '/abc/tab');
});

/** The furthest offset statementItems reads of `text` from `offset`, and its items. */
function furthestRead(text: string, offset: number) {
  let max = 0;
  const input = {
    peek(i: number) {
      max = Math.max(max, i);
      return i >= text.length ? -1 : text.charCodeAt(i);
    },
  };
  return { items: statementItems(input, offset), max };
}

it('reads a statement no further than its look-ahead bound, also inside a word', () => {
  const { items, max } = furthestRead(`select ${'a'.repeat(100_000)}.`, 7);
  assert.equal(items.truncated, true);
  assert.equal(items[0], 'a'.repeat(32));
  assert.ok(max <= 7 + 4000, `read up to ${max}`);
  // A word crossing the bound is read as far as its item (32 characters), no further.
  const crossing = furthestRead(`${' '.repeat(3999)}${'a'.repeat(1000)}`, 0);
  assert.equal(crossing.items.truncated, true);
  assert.ok(crossing.max <= 3999 + 32, `read up to ${crossing.max}`);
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
  // Keywords limited to some statements ask for the statement's first word (statementWord).
  // Twice the statements fetch twice the chunks; reading back to the line start fetched four times.
  const ratio = statements(800) / statements(400);
  assert.ok(ratio < 2.5, `${ratio.toFixed(2)}x the chunks`);
});

it('reads a template on one line once, not from its `|` for each keyword in it', () => {
  // A read that stops inside the template goes on in it (goOnInTemplate in statement.ts).
  const ratio = template(400) / template(200);
  assert.ok(ratio < 2.5, `${ratio.toFixed(2)}x the chunks`);
});

it('keeps CALL and METHOD on the next line one statement, reading the line before as code', () => {
  const call = 'Program(Statement(Keyword,Keyword,Identifier,"."))';
  const commented = 'Statement(Keyword,LineComment,Keyword,Identifier,".")';
  assert.equal(parser.parse('CALL\nMETHOD foo.').toString(), call);
  // An escaped `|` in a template before CALL, and lines longer than any look-behind bound.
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

it('does not close an AMDP SQLScript body on ENDMETHOD followed by 256 spaces and a quote', () => {
  const text = [
    'CLASS cl IMPLEMENTATION.',
    '  METHOD a BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.',
    `    ENDMETHOD${' '.repeat(256)}"note"`,
    '  ENDMETHOD.',
    'ENDCLASS.',
  ].join('\n');
  assert.equal(
    parser.parse(text).toString(),
    'Program(ClassBlock(BlockHeader(CLASS,Identifier,Keyword,"."),MethodBlock(BlockHeader(METHOD,Identifier,Keyword,Keyword,Keyword,Keyword,Keyword,Keyword,Keyword,"."),SqlScript,ENDMETHOD,"."),ENDCLASS,"."))',
  );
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

it('keeps arithmetic, comparisons and literals in the statement scan', () => {
  const input = stream("a + b * c < d - 2, t~x, @host, ( f ), 'x.y', `abc`. WRITE ignored.");
  const items = statementItems(input, 0);
  assert.equal(items.truncated, false);
  assert.deepEqual(
    [...items],
    [
      'a',
      '+',
      'b',
      '*',
      'c',
      '<',
      'd',
      '-',
      '2',
      ',',
      't~x',
      ',',
      '@host',
      ',',
      '()',
      ',',
      "'",
      ',',
      "'",
    ],
  );
});

it('keeps line-leading CASE in SQL and starts a new block after ordinary ABAP', () => {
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
    const source = `${head}\n`;
    assert.equal(inSqlCase(stream(source, source.length)), true, head);
    const finished = `${head}.\n`;
    assert.equal(inSqlCase(stream(finished, finished.length)), false, head);
  }
  for (const head of [
    'TRANSLATE text TO LOWER CASE',
    'FIND pattern IN text RESPECTING CASE',
    'WRITE x',
  ]) {
    const source = `${head}\n`;
    assert.equal(inSqlCase(stream(source, source.length)), false, head);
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
      assert.equal(isSelectLoop(statementItems(stream(query), 0)), loop, query);
    }
  }
});

it('distinguishes a work area named table from a table target before SQL clauses', () => {
  for (const tail of [
    'ORDER BY id',
    'GROUP BY id',
    'UP TO 2 ROWS',
    'FOR ALL ENTRIES IN rows WHERE id = rows-id',
    'WHERE id = 1',
  ]) {
    const query = `id FROM t INTO table ${tail}.`;
    assert.equal(isSelectLoop(statementItems(stream(query), 0)), true, query);
  }
  for (const name of ['order', 'group', 'up', 'for']) {
    const query = `id FROM t INTO TABLE ${name} WHERE id = 1.`;
    assert.equal(isSelectLoop(statementItems(stream(query), 0)), false, query);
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

it('resumes statement scanning after escaped literals and recovers at syntax boundaries', () => {
  for (const literal of [
    "'a'' FROM fake ''b'",
    '`a`` FROM fake ``b`',
    '|a{ |nested| }b|',
    "'unfinished\n",
    '|unfinished\\\n',
  ]) {
    const items = statementItems(stream(`${literal} FROM real.`), 0);
    assert.deepEqual([...items], ["'", 'from', 'real'], literal);
    assert.equal(items.truncated, false, literal);
  }
  for (const source of ["'unfinished", '|unfinished', '|{ x', '|{ x. }| FROM fake.']) {
    const items = statementItems(stream(source), 0);
    assert.deepEqual([...items], ["'"], source);
    assert.equal(items.truncated, false, source);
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
