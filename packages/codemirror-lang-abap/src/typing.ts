// What the document says of the type of a name: with TYPE or LIKE in its declaration, and for an
// inline declaration by the statement it stands in.
import type { Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

import { isChainOperand, operandEnd, operandName, operandText } from './chains.ts';
import { SELECTORS, spanAt } from './nodes.ts';
import { isWord, lowerText, nextOf, prevOf } from './siblings.ts';
import { SQL_SET_OPS, sqlPlaces } from './sql-names.ts';

/**
 * What a declaration says of a name's type, as far as the document tells. Names lower-cased; a
 * name may be a chain of names and selectors (`lcl=>ty_s`, `lif~tt`, `ls-comp`, `lo->get`).
 */
export interface Typing {
  /** `TYPE REF TO name`: a class, an interface or a data type. */
  ref?: string | undefined;
  /**
   * With `ref`: it names a data object, the reference points to data of its type (a table's line):
   * `LIKE REF TO x`, `LOOP AT tab REFERENCE INTO DATA(x)`, `REF #( name )`.
   */
  refData?: boolean;
  /** `TYPE name`, `TYPE TABLE OF name`: a table type stands for its line. */
  type?: string | undefined;
  /** Whether `type` is of the ABAP Dictionary (`FROM t`, `TABLES t`), never one of the document. */
  externalType?: boolean;
  /**
   * `LIKE name`, `LIKE LINE OF name`, `LOOP AT name INTO DATA(x)`, `DATA(x) = name`: typed as a
   * data object; a chain ending in a call (`DATA(x) = lo->name( )`) as the method's RETURNING
   * parameter, a constructor (`DATA(x) = NEW name( )`) as what it gives.
   */
  like?: string | undefined;
  /** BEGIN OF ... END OF: what the structure holds, in order. */
  components?: readonly (Component | Include)[];
}

/** A component of a structure. */
export interface Component {
  /** Its name as declared. */
  label: string;
  /** Where that name starts, counted from the structure's name; a range table's have none. */
  at?: number;
  typing?: Typing | undefined;
}

/** `INCLUDE TYPE t [RENAMING WITH SUFFIX s]` in a structure: it takes over the components of `t`. */
export interface Include {
  include: Typing;
  /** The suffix they get as written, '' without one. */
  suffix: string;
}

/** The lines of a range table of `value`: SIGN, OPTION, LOW and HIGH. */
const rangeOf = (value: Typing | undefined): Typing => ({
  components: [
    { label: 'sign' },
    { label: 'option' },
    { label: 'low', typing: value },
    { label: 'high', typing: value },
  ],
});

/**
 * What TYPE or LIKE at `first`, the token after a declared name, says: `TYPE i`, `TYPE REF TO c`,
 * `TYPE STANDARD TABLE OF t`, `LIKE LINE OF tab`, `TYPE RANGE OF t`; `STRUCTURE s` is a LIKE too.
 */
export function typeClause(first: SyntaxNode | null, doc: Text): Typing | undefined {
  const words = new Set<string>();
  // Classic length in parentheses (`DATA ls(10) TYPE ty`) precedes TYPE/LIKE.
  let name = first?.name === 'ParenGroup' ? nextOf(first) : first;
  for (; name?.name === 'Keyword'; name = nextOf(name)) words.add(lowerText(name, doc));
  const like = words.has('like') || words.has('structure');
  if (!isChainOperand(name) || (!like && !words.has('type'))) return undefined;
  const target = operandText(name, doc);
  if (words.has('ref')) return { ref: target, refData: like };
  const typing = like ? { like: target } : { type: target };
  return words.has('range') ? rangeOf(typing) : typing;
}

/** `SELECT-OPTIONS s FOR f`, `RANGES r FOR f`: a range table of `f`, `first` the token after `s`. */
export function rangeClause(first: SyntaxNode | null, doc: Text): Typing {
  const field = first && nextOf(first);
  return rangeOf(isChainOperand(field) ? { like: operandText(field, doc) } : undefined);
}

// What makes an operand part of a larger expression: `a + b`, `a MOD b`, `a+1(2)`, `REF #( a )->*`.
const CONTINUING = new Set(['Operator', 'OperatorWord', 'OffsetSelector', ...SELECTORS]);

function isContinued(end: SyntaxNode): boolean {
  const next = nextOf(end);
  return !!next && CONTINUING.has(next.name);
}

/**
 * The operand the expression at `first` is, if it is one alone: a data object, table expression,
 * method call or constructor (`gs`, `lt[ 1 ]`, `lo->attr`, `NEW lcl( )->get( )`, `VALUE t( )`).
 */
function soleOperand(first: SyntaxNode | null, doc: Text): string | undefined {
  const name = operandName(first, doc);
  return name && !isContinued(operandEnd(name)) ? operandText(name, doc) : undefined;
}

/** The typing of the expression at `first` if it is one operand or a reference to one (`REF #( x )`). */
export function operandTyping(first: SyntaxNode | null, doc: Text): Typing | undefined {
  const like = soleOperand(first, doc);
  if (like !== undefined) return { like };
  const type = isWord(first, 'ref', doc) ? nextOf(first!) : null;
  if (!type || lowerText(type, doc) !== '#') return undefined;
  const group = nextOf(type);
  if (group?.name !== 'ParenGroup' || isContinued(group)) return undefined;
  const ref = soleOperand(nextOf(group.firstChild!), doc);
  return ref === undefined ? undefined : { ref, refData: true };
}

/**
 * `LOOP AT tab INTO DATA(x)`, `READ TABLE tab ... ASSIGNING FIELD-SYMBOL(<x>)`: a line of `tab`;
 * `REFERENCE INTO DATA(x)` a reference to one. `GROUP BY ... INTO DATA(grp)` binds the group key,
 * not a line of `tab`.
 */
function tableLine(first: SyntaxNode, declaration: SyntaxNode, doc: Text): Typing | undefined {
  for (let node = nextOf(first); node && node.from < declaration.from; node = nextOf(node)) {
    if (isWord(node, 'group', doc)) return undefined;
  }
  // Stops at the declaration at the latest: `LOOP AT INTO DATA(x)`.
  let table = nextOf(first)!;
  while (table.name === 'Keyword') table = nextOf(table)!;
  const line = operandText(table, doc);
  const into = prevOf(declaration)!;
  return isWord(prevOf(into), 'reference', doc) ? { ref: line, refData: true } : { like: line };
}

/** `CATCH cx INTO DATA(lx)`, `WHEN TYPE cx INTO DATA(lx)`: a reference to the one class named. */
function caught(header: SyntaxNode, doc: Text): Typing | undefined {
  const names = header.getChildren('Identifier');
  return names.length === 1 ? { ref: lowerText(names[0]!, doc) } : undefined;
}

/** `ASSIGN src TO FIELD-SYMBOL(<fs>) [CASTING TYPE t]`: like `src`, or what CASTING says. */
function assigned(first: SyntaxNode, declaration: SyntaxNode, doc: Text): Typing | undefined {
  const casting = nextOf(declaration);
  if (isWord(casting, 'casting', doc)) return typeClause(casting, doc);
  return operandTyping(nextOf(first), doc);
}

/** Whether a statement combines queries: the rows of all of them have one type. */
const combinesQueries = (statement: SyntaxNode, doc: Text): boolean =>
  statement.getChildren('Keyword').some((word) => SQL_SET_OPS.has(lowerText(word, doc)));

/** `SELECT * FROM tab INTO [TABLE] @DATA(x)`: a row of `tab`, where that is the only source. */
function selectedRow(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const parent = declaration.parent!;
  const target = parent.name === 'HostExpression' ? parent : declaration;
  const word = prevOf(target);
  const into = isWord(word, 'table', doc) ? prevOf(word!) : word;
  const statement = target.parent!;
  if (!isWord(into, 'into', doc) || combinesQueries(statement, doc)) return undefined;
  const query = spanAt(sqlPlaces(statement, doc), declaration.from)?.query;
  if (!query?.all || query.sources.length > 1) return undefined;
  const table = query.sources[0]?.table;
  return table ? { type: table, externalType: true } : undefined;
}

/** What the statement an inline declaration stands in says of its type, `DATA(x)` at `declaration`. */
export function inlineTyping(declaration: SyntaxNode, doc: Text): Typing | undefined {
  const operator = nextOf(declaration);
  if (operator && lowerText(operator, doc) === '=') return operandTyping(nextOf(operator), doc);
  const header = declaration.parent!;
  const first = header.firstChild!;
  switch (lowerText(first, doc)) {
    case 'loop':
      return tableLine(first, declaration, doc);
    case 'read':
      return isWord(nextOf(first), 'table', doc) ? tableLine(first, declaration, doc) : undefined;
    case 'catch':
    case 'when':
      return caught(header, doc);
    case 'assign':
      return assigned(first, declaration, doc);
    default:
      return selectedRow(declaration, doc);
  }
}
