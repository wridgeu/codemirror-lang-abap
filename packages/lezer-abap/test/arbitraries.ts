// fast-check generators for ABAP-like source, shared by both packages' property tests.
import * as fc from 'fast-check';

// Statement and token fragments that stress block detection, look-ahead and recovery: openers
// without closers, closers without openers, half-typed statements, unclosed literals and brackets.
const PIECES = [
  'IF a = 1.',
  'ELSEIF b = 2.',
  'ELSE.',
  'ENDIF.',
  'CASE a.',
  'WHEN 1.',
  'WHEN OTHERS.',
  'ENDCASE.',
  'LOOP AT lt INTO DATA(x).',
  'ENDLOOP.',
  'AT NEW f.',
  'AT FIRST.',
  'ENDAT.',
  'DO 3 TIMES.',
  'ENDDO.',
  'WHILE a < 1.',
  'ENDWHILE.',
  'TRY.',
  'CATCH cx_root INTO DATA(e).',
  'CLEANUP.',
  'ENDTRY.',
  'SELECT * FROM t INTO @DATA(w).',
  'SELECT SINGLE * FROM t INTO @w.',
  'ENDSELECT.',
  'SELECT a FROM t WHERE b IN ( SELECT b FROM t2 ) INTO TABLE @r.',
  'SELECT a,\n  CASE WHEN b = 1 THEN 2\n  ELSE 3 END AS c FROM t INTO TABLE @r.',
  'WITH +c AS ( SELECT a FROM t ) SELECT * FROM +c INTO @DATA(r).',
  'ENDWITH.',
  'CLASS c DEFINITION.',
  'PUBLIC SECTION.',
  'PRIVATE SECTION.',
  'CLASS c IMPLEMENTATION.',
  'ENDCLASS.',
  'INTERFACE i.',
  'ENDINTERFACE.',
  'METHOD m.',
  'ENDMETHOD.',
  'FORM f.',
  'ENDFORM.',
  'START-OF-SELECTION.',
  'AT SELECTION-SCREEN.',
  'TYPES: BEGIN OF ty,',
  'a TYPE i,',
  'END OF ty.',
  'DEFINE m.',
  'END-OF-DEFINITION.',
  'EXEC SQL.',
  'ENDEXEC.',
  'x = |a{ b }c|.',
  'y = COND #(',
  'WHEN a = 1 THEN 2 ).',
  'method = 1.',
  'ls-comp = lo->m( )->n( zcl=>c ).',
  '<fs>',
  '@lv',
  '##NEEDED',
  '!name',
  'a~b',
  String.raw`\_assoc`,
  '" comment',
  '\n* star comment',
  'x = 1',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '|',
  "'",
  '`',
  '.',
  ',',
  ':',
  '-',
  '=>',
  '->*',
];
const SEPARATORS = [' ', '\n', '\r\n', '\n  ', '', '\t'];

/** ABAP-like source of up to `maxPieces` fragments. */
export const abapSource = (maxPieces = 60) =>
  fc
    .array(fc.tuple(fc.constantFrom(...PIECES), fc.constantFrom(...SEPARATORS)), {
      maxLength: maxPieces,
    })
    .map((parts) => parts.map(([piece, sep]) => piece + sep).join(''));

/** One text change to `doc`: its range and inserted text. */
export const editOf = (doc: string) =>
  fc
    .tuple(
      fc.nat(doc.length),
      fc.nat(8),
      fc.oneof(fc.constantFrom(...PIECES), fc.string({ maxLength: 4 })),
    )
    .map(([from, length, insert]) => ({ from, to: Math.min(doc.length, from + length), insert }));
