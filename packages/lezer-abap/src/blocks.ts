import type { InputStream, Stack } from '@lezer/lr';

import {
  COLON,
  PERIOD,
  atLineStart,
  endsOperand,
  lineText,
  nameEnd,
  nextWord,
  skipBlank,
} from './chars.ts';
import {
  type Block,
  type Context,
  IN_CASE,
  IN_FLOW_LOGIC,
  IN_IF,
  IN_PROCEDURE,
  IN_TRY,
  MAX_BLOCK_DEPTH,
  afterKeyword,
  contextOf,
  opensBlock,
} from './context.ts';
import { BLOCK, type Cond, type Entry, type Word, findEntry, wordSet } from './entries.ts';
import { isAssigned, isSqlAlias, usedAsName } from './names.ts';
import { byDatabase, closesHere } from './native-sql.ts';
import * as terms from './parser.terms.ts';
import {
  CASE_ADDITION,
  SQL_STATEMENTS,
  isSelectLoop,
  isWithLoop,
  statementOutline,
} from './statement.ts';

// Whether a block word (IF, LOOP, METHOD, ENDIF, ...) opens, branches or closes its block where it
// stands, and what a half-typed statement leaves open before it.

/** A look ahead deciding whether a block word opens its block: its term, or null. */
type Condition = (input: InputStream, stack: Stack, word: Word) => number | null;

/** The condition that one of `words` follows the block word. */
function before(words: string): Condition {
  const next = wordSet(words);
  return (input, _stack, { entry, end }) =>
    next.has(nextWord(input, end).word) ? entry.term : null;
}

// `AT SELECTION-SCREEN`, `AT PF5`, ...: a report event, not a control level of a loop.
const SCREEN_EVENT = /^(?:selection-screen|line-selection|user-command|pf\d\d?)$/u;
// `CLASS c DEFINITION DEFERRED`, `INTERFACE i LOAD`, `CLASS c DEFINITION LOCAL FRIENDS f`: no body.
const DECLARATIONS = wordSet('deferred load local');

const CONDITIONS: Readonly<Record<Cond, Condition>> = {
  of: before('of'),
  on: before('change'),
  exec: before('sql'),
  process: before('before after on'),
  section: before('section'),
  class(input, _stack, { entry, end }) {
    const kind = nextWord(input, nameEnd(input, end));
    if (kind.word !== 'definition') return kind.word === 'implementation' ? entry.term : null;
    return DECLARATIONS.has(nextWord(input, kind.end).word) ? null : entry.term;
  },
  interface: (input, _stack, { entry, end }) =>
    DECLARATIONS.has(nextWord(input, nameEnd(input, end)).word) ? null : entry.term,
  at(input, stack, { entry, end }) {
    if (SCREEN_EVENT.test(nextWord(input, end).word)) return terms.EventKeyword;
    return contextOf(stack).block.loop === 'loop' ? entry.term : null;
  },
  catch: (input, _stack, { entry, end }) =>
    nextWord(input, end).word === 'system-exceptions' ? terms.CATCH_SYSTEM_EXCEPTIONS : entry.term,
  // `GET node [LATE] [FIELDS ...]`; the other GET statements go on with a keyword (`GET TIME`).
  get(input, _stack, { entry, end }) {
    const node = nextWord(input, end);
    if (!node.word || findEntry(node.word)) return null;
    let next = nextWord(input, node.end);
    if (next.word === 'late') next = nextWord(input, next.end);
    return next.word === 'fields' || input.peek(next.end) === PERIOD ? entry.term : null;
  },
  select: (input, _stack, { entry, end }) =>
    isSelectLoop(statementOutline(input, end)) ? entry.term : null,
  with: (input, _stack, { entry, end }) =>
    isWithLoop(statementOutline(input, end)) ? entry.term : null,
};

/** The block term of a block word without a look ahead in CONDITIONS, or null. */
function plainBlockTerm(input: InputStream, { entry, end }: Word) {
  const { term } = entry;
  switch (term) {
    case terms.ENDEXEC:
      // `:endexec` is a native SQL host variable, `endexec.col` a qualified column.
      return input.peek(-1) !== COLON && closesHere(input, end, atLineStart(input)) ? term : null;
    case terms.METHOD:
      return byDatabase(input, end) ? terms.AmdpMethod : term;
    case terms.FORM:
      // FORM ... DEFINITION declares a subroutine.
      return nextWord(input, nameEnd(input, end)).word === 'definition' ? null : term;
    default:
      return term;
  }
}

// Branches start only inside their block: elsewhere (`CAS y.` mistyped) WHEN is a plain word.
const BRANCH_NEEDS: ReadonlyMap<number, number> = new Map([
  [terms.WHEN, IN_CASE],
  [terms.ELSEIF, IN_IF],
  [terms.ELSE, IN_IF],
  [terms.CATCH, IN_TRY],
  [terms.CLEANUP, IN_TRY],
]);
const CLASS_PARTS: ReadonlySet<number> = new Set([
  terms.CLASS,
  terms.INTERFACE,
  terms.SectionKeyword,
]);
const CONTROL_OPENERS: ReadonlySet<number> = new Set([
  terms.IF,
  terms.CASE,
  terms.LOOP,
  terms.DO,
  terms.WHILE,
  terms.TRY,
  terms.SELECT,
  terms.WITH,
  terms.CATCH_SYSTEM_EXCEPTIONS,
  terms.PROVIDE,
  terms.ON,
  terms.CHAIN,
  terms.TEST_SEAM,
  terms.TEST_INJECTION,
]);

/**
 * Whether the block term is out of place in `block` and its word a plain one: a branch outside its
 * block, a control block directly in a class or interface (it would end the class), or MODULE in
 * dynpro flow logic, where it calls a module.
 */
function misplaced({ mask, opener }: Block, term: number) {
  const needs = BRANCH_NEEDS.get(term);
  if (needs !== undefined) return (mask & needs) === 0;
  if (term === terms.MODULE) return (mask & IN_FLOW_LOGIC) !== 0;
  return CONTROL_OPENERS.has(term) && CLASS_PARTS.has(opener);
}

/** The block term the word at the input position stands for, or null for a plain word. */
function blockTerm(input: InputStream, stack: Stack, word: Word) {
  // `method = 'GET'.`, `at = 1.`, `catch = 1.` assign to a variable named like a block word.
  if (isAssigned(input, word.end)) return null;
  const { cond } = word.entry;
  const term = cond ? CONDITIONS[cond](input, stack, word) : plainBlockTerm(input, word);
  if (term === null) return null;
  const { block } = contextOf(stack);
  const tooDeep = opensBlock(term) && block.depth >= MAX_BLOCK_DEPTH;
  return tooDeep || misplaced(block, term) ? null : term;
}

// The blocks that hold tokens only, with the word that ends them: all other block words are plain
// words in a macro body and in native SQL.
const OPAQUE: ReadonlyMap<number, number> = new Map([
  [terms.DEFINE, terms.END_OF_DEFINITION],
  [terms.EXEC, terms.ENDEXEC],
]);

// None of these declarations may start inside a procedure.
const PROCEDURE_WORDS: ReadonlySet<number> = new Set([
  terms.METHOD,
  terms.AmdpMethod,
  terms.FORM,
  terms.FUNCTION,
  terms.MODULE,
  terms.CLASS,
  terms.INTERFACE,
]);

/**
 * Whether a declaration starts in a block of an open procedure, which lacks its END keyword: it
 * ends the control blocks and the method (blockEnd, one each). Error recovery would rather drop the
 * word than end two or more blocks, and costs a simulated parse per stack. It ends only what holds
 * no blockEnd: another procedure or a class.
 */
const endsBlocks = (stack: Stack, term: number) =>
  (contextOf(stack).block.mask & IN_PROCEDURE) !== 0 &&
  PROCEDURE_WORDS.has(term) &&
  stack.canShift(terms.blockEnd);

// Block words with a look ahead that also go on other statements, so that one after a statement
// without its period does not end it: `JOIN t⏎ ON`, `SPLIT a⏎ AT`, `UNION⏎ SELECT`.
const ADDITIONS: ReadonlySet<Cond | ''> = new Set([
  'of',
  'at',
  'on',
  'with',
  'select',
  'get',
  'process',
]);

/**
 * Whether the block word `entry` ends an unfinished statement before it when it starts a line,
 * unless it goes on it (goesOn).
 */
export const endsStatementBefore = ({ kind, cond }: Entry): boolean =>
  kind === BLOCK && !ADDITIONS.has(cond);

// Opening words that are a statement with nothing but their period.
const STAND_ALONE = wordSet('else try do cleanup chain');

/** Whether the block word is a whole statement with its period: `ENDIF.`, `TRY.`, `INITIALIZATION.` */
const standsAlone = ({ word, term }: Entry) =>
  !opensBlock(term) || term === terms.EventKeyword || STAND_ALONE.has(word);

/**
 * Whether an opening block word ends its line without a period, after a line without one: a name
 * in a list (`EXCEPTIONS⏎ error⏎ loop⏎ OTHERS.`), not the start of a block.
 */
const aloneOnLine = (input: InputStream, { entry, end }: Word) =>
  opensBlock(entry.term) && /^\s*(?:"|$)/u.test(lineText(input, end));

// Block words inside an expression: CASE in ABAP SQL, WHEN / ELSE there, in COND and in SWITCH,
// and the WHILE of FOR, all in the brackets of a constructor operator.
const IN_SQL = wordSet('case when else');
export const IN_BRACKETS = wordSet('when else while');

const inExpression = ({ group, first }: Context, word: string) =>
  (SQL_STATEMENTS.has(first) && IN_SQL.has(word)) ||
  (group?.outer.last === 'type' && IN_BRACKETS.has(word));

// Where a block word goes on a statement, as abaplint's statements spell them (scripts/check-blocks
// derives the pairs from them and fails on one missing here). By the word before it: `CALL⏎ METHOD`,
// `RECEIVE RESULTS FROM⏎ FUNCTION`, `BY KERNEL⏎ MODULE`, `UPPER⏎ CASE`. SQL CASE / WHEN / ELSE
// are left to inExpression, and MODULE in flow logic to misplaced.
export const TAKEN_AFTER: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['method', wordSet('call')],
  ['function', wordSet('call from for table scalar database print-control selection-screen')],
  ['module', wordSet('kernel')],
  ['case', CASE_ADDITION],
]);
// By the word after it, where a name or operand comes before: `PERFORM x⏎ IF FOUND`, `ASSIGN a TO
// <fs>⏎ ELSE UNASSIGN`, `SCAN ... ENHANCEMENT OPTIONS INTO`.
export const TAKEN_BEFORE: ReadonlyMap<string, string> = new Map([
  ['if', 'found'],
  ['else', 'unassign'],
  ['enhancement', 'options'],
]);

/**
 * The context before the word as its statement reads it: after a chain's colon or a comma of a
 * chained statement, the one before the colon (`CALL: METHOD a,⏎ METHOD b` is `CALL METHOD a. CALL
 * METHOD b.`). Null after a comma or colon elsewhere.
 */
function statementBefore(context: Context) {
  if (context.last !== 'comma' && context.last !== 'colon') return context;
  return context.group ? null : context.chain;
}

/** Whether the word before or after the block word takes it (TAKEN_AFTER / TAKEN_BEFORE). */
function isTaken(input: InputStream, context: Context, { entry, end }: Word) {
  if (TAKEN_BEFORE.get(entry.word) === nextWord(input, end).word) return true;
  const takers = TAKEN_AFTER.get(entry.word);
  const statement = statementBefore(context);
  return takers !== undefined && statement !== null && afterKeyword(statement, takers);
}

// Logical words that stand between operands; not NOT and IS, which keywords follow (IS NOT INITIAL).
const LOGICAL_WORDS = wordSet('and or equiv between');

/** Whether the word is the operand that an operator or a logical word awaits: `x =⏎ method.` */
function isAwaited(input: InputStream, context: Context, { end }: Word) {
  if (context.last !== 'operator' && !afterKeyword(context, LOGICAL_WORDS)) return false;
  return (
    endsOperand(input.peek(skipBlank(input, end))) || LOGICAL_WORDS.has(nextWord(input, end).word)
  );
}

/**
 * Whether a block word first on its line goes on the unfinished statement before it: in an
 * expression, next to a word that takes it, as a name of a list, or as a name by what follows it.
 * Otherwise it starts a statement: that one is still being typed (`x =⏎ENDIF.`, `f(⏎LOOP AT lt.`).
 */
function goesOn(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  if (standsAlone(entry) && input.peek(skipBlank(input, end)) === PERIOD) return false;
  return (
    aloneOnLine(input, word) ||
    inExpression(context, entry.word) ||
    isSqlAlias(context) ||
    isTaken(input, context, word) ||
    isAwaited(input, context, word) ||
    usedAsName(input, context, word)
  );
}

// What a half-typed statement leaves open before a block word: tokens without a length end it.
const ENDINGS = [terms.MissingClose, terms.structBreak, terms.implicitPeriod];

/**
 * Token for a block or event word: its term where it opens, branches or closes a block, a token
 * that ends what is unfinished before it, or null for a plain word.
 */
export function blockToken(input: InputStream, stack: Stack, word: Word): number | null {
  const { entry } = word;
  const context = contextOf(stack);
  const closer = OPAQUE.get(context.block.opener);
  // In the header of such a block its closer does not fit yet.
  if (closer !== undefined && stack.canShift(closer)) {
    return entry.term === closer ? blockTerm(input, stack, word) : null;
  }
  // BEGIN OF / END OF stand inside a statement.
  if (entry.cond === 'of') return stack.canShift(entry.term) ? blockTerm(input, stack, word) : null;
  if (context.last !== 'start') {
    const breaks = endsStatementBefore(entry) && atLineStart(input);
    if (!breaks || goesOn(input, context, word)) return null;
  }
  const term = blockTerm(input, stack, word);
  if (term === null) return null;
  // Before METHOD: an enhancement holds methods, but none in a method.
  if (endsBlocks(stack, term)) return terms.blockEnd;
  if (stack.canShift(term)) return term;
  // Without one of them, the parser's error recovery closes what is open (ENDIF without its IF).
  return ENDINGS.find((ending) => stack.canShift(ending)) ?? term;
}
