import type { InputStream, Stack } from '@lezer/lr';

import {
  COLON,
  DQUOTE,
  NEWLINE,
  PERIOD,
  PLUS,
  atLineStart,
  isLineSpace,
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
  IN_METHOD,
  IN_PROCEDURE,
  IN_TRY,
  MAX_BLOCK_DEPTH,
  afterKeyword,
  contextOf,
  opensBlock,
} from './context.ts';
import { BLOCK, type Cond, type Word, findEntry, wordSet } from './entries.ts';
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

/** A look ahead deciding whether a block word opens its block: its term, or -1. */
type Condition = (input: InputStream, stack: Stack, word: Word) => number;

/** The condition that one of `words` follows the block word. */
function before(words: string): Condition {
  const next = wordSet(words);
  return (input, _stack, { entry, end }) => (next.has(nextWord(input, end).word) ? entry.term : -1);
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
  class(input, _stack, { entry, end }) {
    const name = nameEnd(input, end);
    if (name < 0) return -1;
    const kind = nextWord(input, name);
    if (kind.word === 'implementation') return entry.term;
    if (kind.word !== 'definition') return -1;
    return DECLARATIONS.has(nextWord(input, kind.end).word) ? -1 : entry.term;
  },
  interface(input, _stack, { entry, end }) {
    const name = nameEnd(input, end);
    return name < 0 || DECLARATIONS.has(nextWord(input, name).word) ? -1 : entry.term;
  },
  at(input, stack, { entry, end }) {
    if (SCREEN_EVENT.test(nextWord(input, end).word)) return terms.EventKeyword;
    return contextOf(stack).block.loop === 'loop' ? entry.term : -1;
  },
  catch: (input, _stack, { entry, end }) =>
    nextWord(input, end).word === 'system-exceptions' ? terms.CATCH_SYSTEM_EXCEPTIONS : entry.term,
  // `GET node [LATE] [FIELDS ...]`; the other GET statements go on with a keyword (`GET TIME`).
  get(input, _stack, { entry, end }) {
    const node = nextWord(input, end);
    if (!node.word || findEntry(node.word)) return -1;
    let next = nextWord(input, node.end);
    if (next.word === 'late') next = nextWord(input, next.end);
    return next.word === 'fields' || input.peek(next.end) === PERIOD ? entry.term : -1;
  },
  select: (input, _stack, { entry, end }) =>
    isSelectLoop(statementOutline(input, end)) ? entry.term : -1,
  with: (input, _stack, { entry, end }) =>
    input.peek(skipBlank(input, end)) === PLUS && isWithLoop(statementOutline(input, end))
      ? entry.term
      : -1,
};

/** The block term of a block word without a look ahead in CONDITIONS, or -1. */
function plainBlockTerm(input: InputStream, { entry, end }: Word) {
  const { term } = entry;
  switch (term) {
    case terms.ENDEXEC:
      // `:endexec` is a native SQL host variable, `endexec.col` a qualified column.
      return input.peek(-1) !== COLON && closesHere(input, end, atLineStart(input)) ? term : -1;
    case terms.METHOD:
      return byDatabase(input, end) ? terms.AmdpMethod : term;
    case terms.FORM: {
      // FORM ... DEFINITION declares a subroutine.
      const name = nameEnd(input, end);
      return name >= 0 && nextWord(input, name).word === 'definition' ? -1 : term;
    }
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

/** The block term the word at the input position stands for, or -1 for a plain word. */
function blockTerm(input: InputStream, stack: Stack, word: Word) {
  // `method = 'GET'.`, `at = 1.`, `catch = 1.` assign to a variable named like a block word.
  if (isAssigned(input, word.end)) return -1;
  const { cond } = word.entry;
  const term = cond ? CONDITIONS[cond](input, stack, word) : plainBlockTerm(input, word);
  if (term < 0) return -1;
  const { block } = contextOf(stack);
  const tooDeep = opensBlock(term) && block.depth >= MAX_BLOCK_DEPTH;
  return tooDeep || misplaced(block, term) ? -1 : term;
}

/**
 * Whether the parser is in a macro body or native SQL, where block keywords are plain words. No
 * block opens inside one, so its DEFINE / EXEC is the innermost open block: only then is the parser
 * asked, which costs a simulated parse for each closing keyword.
 */
function isOpaque(stack: Stack) {
  const { opener } = contextOf(stack).block;
  if (opener === terms.DEFINE) return stack.canShift(terms.END_OF_DEFINITION);
  return opener === terms.EXEC && stack.canShift(terms.ENDEXEC);
}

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
 * Whether a procedure word starting a statement in a block of an open procedure ends that block
 * (blockEnd, one each): the control blocks, and the method. METHOD then starts the next method of
 * the class (a method lacks only its ENDMETHOD); another word leaves the outermost procedure or
 * class that lacks its END keyword to error recovery, and the next one starts cleanly. Recovery
 * would rather drop the word than end two or more blocks, and costs a simulated parse per stack.
 */
function endsBlocks(stack: Stack, term: number) {
  const { mask, depth } = contextOf(stack).block;
  if (!(mask & IN_PROCEDURE) || !PROCEDURE_WORDS.has(term)) return false;
  const nextMethod = term === terms.METHOD || term === terms.AmdpMethod;
  const siblingMethod = nextMethod && (mask & IN_METHOD) !== 0;
  return (depth >= 2 || siblingMethod) && stack.canShift(terms.blockEnd);
}

const SQL_CASE_TERMS: ReadonlySet<number> = new Set([terms.CASE, terms.WHEN, terms.ELSE]);

/**
 * Whether a block word first on its line goes on the expression it is in: CASE / WHEN / ELSE in an
 * SQL statement, or one inside brackets (COND / SWITCH / FOR span lines) unless a period ends its
 * line: a whole block statement (`foo( a = 1⏎ENDSELECT.`) ends the brackets left open.
 */
function staysInLine(input: InputStream, context: Context, term: number, end: number) {
  if (context.group) return input.peek(skipBlank(input, end)) !== PERIOD;
  return SQL_CASE_TERMS.has(term) && SQL_STATEMENTS.has(context.first);
}

/**
 * Whether an opening block word ends its line without a period, after a line without one: a name
 * in a list (`EXCEPTIONS⏎ error⏎ loop⏎ OTHERS.`), not the start of a block.
 */
function aloneOnLine(input: InputStream, { entry, end }: Word) {
  let i = end;
  while (isLineSpace(input.peek(i))) i++;
  const c = input.peek(i);
  return opensBlock(entry.term) && (c === NEWLINE || c === DQUOTE || c === -1);
}

// Where a block word goes on a statement, as abaplint's statements spell them (scripts/check-blocks
// derives the pairs from them and fails on one missing here). By the word before it: `CALL⏎ METHOD`,
// `RECEIVE RESULTS FROM⏎ FUNCTION`, `BY KERNEL⏎ MODULE`, `UPPER⏎ CASE`. SQL CASE / WHEN / ELSE
// are left to staysInLine, and MODULE in flow logic to misplaced.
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
 * Whether the block word `word` ends an open statement when it starts a line (breakBefore): one
 * without a look ahead deciding whether it opens its block (CONDITIONS).
 */
export function endsStatementBefore(word: string): boolean {
  const entry = findEntry(word);
  return entry?.kind === BLOCK && !entry.cond;
}

/**
 * The context before the word as its statement reads it: after a chain's colon or a comma of a
 * chained statement, the one before the colon (`CALL: METHOD a,⏎ METHOD b` is `CALL METHOD a. CALL
 * METHOD b.`). Null after a comma or colon elsewhere.
 */
function statementBefore(context: Context) {
  if (context.last !== 'comma' && context.last !== 'colon') return context;
  return context.group ? null : context.chain;
}

// Logical words a statement goes on after; not NOT and IS, which keywords follow (IS NOT INITIAL).
const OPERAND_AFTER = wordSet('and or equiv between');

/**
 * Whether a block word continues the statement on its own line: next to a word that takes it
 * (TAKEN_AFTER / TAKEN_BEFORE, comments between), a name in a list, or a name by the rules that
 * read keywords as names (`x =⏎ method.`), or an operand after AND / OR (`a = 1 AND⏎ case = 2`).
 */
function isAddition(input: InputStream, context: Context, word: Word) {
  const { entry, end } = word;
  if (aloneOnLine(input, word) || context.last === 'operator') return true;
  if (afterKeyword(context, OPERAND_AFTER) || isSqlAlias(context)) return true;
  const next = TAKEN_BEFORE.get(entry.word);
  if (next !== undefined && nextWord(input, end).word === next) return true;
  const takers = TAKEN_AFTER.get(entry.word);
  const statement = statementBefore(context);
  if (takers && statement && afterKeyword(statement, takers)) return true;
  return usedAsName(input, context, word);
}

/** Whether a chain item goes on (`if TYPE i,` after `,`), or a macro body or native SQL is open. */
function continuesStatement(input: InputStream, stack: Stack, end: number) {
  if (contextOf(stack).last === 'comma') {
    const next = nextWord(input, end).word;
    if (next === 'type' || next === 'like' || !next) return true;
  }
  return isOpaque(stack);
}

/**
 * For a block word that cannot continue the parse: a structBreak / implicitPeriod ending the
 * half-typed structure or statement before it, its term at a statement start, or -1.
 */
function breakBefore(input: InputStream, stack: Stack, word: Word) {
  const context = contextOf(stack);
  const started = context.last === 'start';
  // A block word first on its line that cannot continue the open statement or structure ends them,
  // unless the line ends a chain item (`if TYPE i,`), it is a macro body or it goes on an
  // expression (staysInLine).
  if (!started && (word.entry.cond || !atLineStart(input))) return -1;
  if (continuesStatement(input, stack, word.end)) return -1;
  if (!started && isAddition(input, context, word)) return -1;
  const term = blockTerm(input, stack, word);
  if (term < 0 || (!started && staysInLine(input, context, term, word.end))) return -1;
  for (const ending of [terms.MissingClose, terms.structBreak, terms.implicitPeriod]) {
    if (stack.canShift(ending)) return ending;
  }
  if (!started) return -1;
  // Otherwise the parser's error recovery closes what is open (ENDIF at a statement start).
  return endsBlocks(stack, term) ? terms.blockEnd : term;
}

/** Whether the parser can use a block term the word stands for, tested before any look ahead. */
function fits(stack: Stack, { entry }: Word) {
  if (stack.canShift(entry.term)) return true;
  if (entry.cond === 'at') return stack.canShift(terms.EventKeyword);
  return entry.cond === 'catch' && stack.canShift(terms.CATCH_SYSTEM_EXCEPTIONS);
}

/**
 * Token for a block or event word: its term where it fits, a zero-length structBreak /
 * implicitPeriod that ends a half-typed structure or statement before it, or -1 (plain word).
 */
export function blockToken(input: InputStream, stack: Stack, word: Word) {
  const { entry } = word;
  // Block keywords count where the parser can use them. Mid-statement they are plain words
  // (`LOOP AT`, `CALL METHOD`, `IGNORING CASE`, `WITH KEY`); BEGIN / END only before OF.
  if (fits(stack, word)) {
    const term = blockTerm(input, stack, word);
    // Only enhancements outside methods can contain method implementations.
    if (entry.term === terms.METHOD && term >= 0 && endsBlocks(stack, term)) return terms.blockEnd;
    if (term < 0 || stack.canShift(term)) return term;
  }
  return entry.cond === 'of' ? -1 : breakBefore(input, stack, word);
}
