import type { InputStream, Stack } from '@lezer/lr';

import {
  PERIOD,
  atLineStart,
  endsLine,
  endsOperand,
  nameEnd,
  nextWord,
  skipBlank,
} from './chars.ts';
import {
  type Block,
  type Context,
  MAX_BLOCK_DEPTH,
  afterKeyword,
  contextOf,
  goesOnBlock,
  opensBlock,
  takes,
} from './context.ts';
import { type Cond, type Entry, type Word, wordSet } from './entries.ts';
import { isAssigned, isSqlAlias, usedAsName } from './names.ts';
import { byDatabase, closesSql } from './native-sql.ts';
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
const GET_ADDITIONS = wordSet('late fields');
// `GET` statements that take an operand right after the keyword (`GET BADI fields.`, `GET BIT late`).
const GET_TAKES_OPERAND = wordSet('badi bit dataset pf-status');

const CONDITIONS: Readonly<Record<Cond, Condition>> = {
  of: before('of'),
  on: before('change'),
  exec: before('sql'),
  process: before('before after on'),
  section: before('section'),
  class(input, _stack, { entry, end }) {
    const kind = nextWord(input, nameEnd(input, end));
    if (kind.word !== 'definition') return kind.word === 'implementation' ? entry.term : null;
    return DECLARATIONS.has(nextWord(input, kind.end).word) ? null : terms.ClassDefinition;
  },
  interface: (input, _stack, { entry, end }) =>
    DECLARATIONS.has(nextWord(input, nameEnd(input, end)).word) ? null : entry.term,
  at(input, stack, { entry, end }) {
    if (SCREEN_EVENT.test(nextWord(input, end).word)) return terms.EventKeyword;
    return contextOf(stack).block.takesAt ? entry.term : null;
  },
  catch: (input, _stack, { entry, end }) =>
    nextWord(input, end).word === 'system-exceptions' ? terms.CATCH_SYSTEM_EXCEPTIONS : entry.term,
  // `GET node [LATE] [FIELDS ...]`; the other GET statements go on with a keyword (`GET TIME`). A
  // word on the next line is no node, but the statement below a half-typed GET (`GET⏎ EXIT.`).
  // `LATE` and `FIELDS` appear only on GET events (unless the keyword takes an operand directly,
  // like `GET BADI fields.`), so `GET time LATE.` is still an event.
  get(input, _stack, word) {
    const { entry, end } = word;
    const node = nextWord(input, end);
    if (!node.word || GET_TAKES_OPERAND.has(node.word) || aloneOnLine(input, word)) return null;
    const next = nextWord(input, node.end);
    const isEvent = next.word
      ? GET_ADDITIONS.has(next.word)
      : !entry.followers!.has(node.word) && input.peek(next.end) === PERIOD;
    return isEvent ? entry.term : null;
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
    case terms.METHOD:
      return byDatabase(input, end) ? terms.AmdpMethod : term;
    case terms.FORM:
      // FORM ... DEFINITION declares a subroutine.
      return nextWord(input, nameEnd(input, end)).word === 'definition' ? null : term;
    default:
      return term;
  }
}

const METHODS: ReadonlySet<number> = new Set([terms.METHOD, terms.AmdpMethod]);
// What holds declarations, and no METHOD.
const DEFINITIONS: ReadonlySet<number> = new Set([
  terms.ClassDefinition,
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
  terms.EXEC,
]);

/**
 * Whether the block term is out of place in `block` and its word a plain one: a control block
 * directly in a class or interface, a section outside of a class definition, METHOD in a definition
 * (METHODS, still being typed), or MODULE in dynpro flow logic, where it calls a module.
 */
function misplaced(block: Block, term: number) {
  const { opener } = block;
  if (term === terms.MODULE) return takes(block, term);
  if (METHODS.has(term)) return DEFINITIONS.has(opener);
  if (term === terms.SectionKeyword) return opener !== terms.ClassDefinition && opener !== term;
  return CONTROL_OPENERS.has(term) && (opener === terms.CLASS || DEFINITIONS.has(opener));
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

// The look aheads of block words that also go on many statements: first on a line, they do not end
// a statement without its period. `JOIN t⏎ ON`, `SPLIT a⏎ AT`, `UNION⏎ SELECT`.
export const ADDITIONS: ReadonlySet<Cond | ''> = new Set(['at', 'on', 'with', 'select']);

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
  opensBlock(entry.term) && endsLine(input, end);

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

/** Whether the word before or after the block word takes it (TAKEN_AFTER / TAKEN_BEFORE). */
function isTaken(input: InputStream, context: Context, { entry, end }: Word) {
  if (TAKEN_BEFORE.get(entry.word) === nextWord(input, end).word) return true;
  const takers = TAKEN_AFTER.get(entry.word);
  return takers !== undefined && afterKeyword(context, takers);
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

// What no control block holds and no procedure either: procedures, events and classes.
const PROCESSING_BLOCKS: ReadonlySet<number> = new Set([
  terms.METHOD,
  terms.AmdpMethod,
  terms.FORM,
  terms.FUNCTION,
  terms.MODULE,
  terms.CLASS,
  terms.ClassDefinition,
  terms.INTERFACE,
  terms.EventKeyword,
  terms.FlowEvent,
]);
const PROCEDURE_ENDS = [terms.ENDMETHOD, terms.ENDFORM, terms.ENDFUNCTION, terms.ENDMODULE];

/**
 * What a block word that starts a statement does there: its term where it fits, blockEnd where the
 * block it stands in lacks its END keyword (one for each of them), or null for a plain word, as an
 * END or a branch of no open block is (`ENDIF.` while its IF is typed anew). Lezer's error recovery
 * would drop the word or end blocks that go on.
 */
function placed(input: InputStream, stack: Stack, word: Word, term: number) {
  const { block } = contextOf(stack);
  if (goesOnBlock(term) && !takes(block, term)) return null;
  const isProcessing = PROCESSING_BLOCKS.has(term);
  // An enhancement holds processing blocks, but not in a procedure.
  const leaves = isProcessing && PROCEDURE_ENDS.some((end) => takes(block, end));
  if (stack.canShift(term) && !leaves) return term;
  // Without its name it ends nothing yet: FORM may become FORMAT, and INTERFACE INTERFACES.
  const isNameless = isProcessing && !standsAlone(word.entry) && aloneOnLine(input, word);
  return isNameless ? null : terms.blockEnd;
}

/**
 * Token for a block or event word: its term where it opens, branches or closes a block, a token
 * that ends what is unfinished before it, or null for a plain word.
 */
export function blockToken(input: InputStream, stack: Stack, word: Word): number | null {
  const { entry, end } = word;
  const context = contextOf(stack);
  const closer = OPAQUE.get(context.block.opener);
  // In the header of such a block its closer does not fit yet.
  if (closer !== undefined && stack.canShift(closer)) {
    // `endexec.col` is a column.
    const isColumn = closer === terms.ENDEXEC && !closesSql(input, end, atLineStart(input));
    return entry.term === closer && !isColumn ? closer : null;
  }
  // BEGIN OF / END OF stand inside a statement.
  if (entry.cond === 'of') return stack.canShift(entry.term) ? blockTerm(input, stack, word) : null;
  if (context.last !== 'start') {
    const breaks = !ADDITIONS.has(entry.cond) && atLineStart(input);
    if (!breaks || goesOn(input, context, word)) return null;
  }
  const term = blockTerm(input, stack, word);
  if (term === null) return null;
  return ENDINGS.find((ending) => stack.canShift(ending)) ?? placed(input, stack, word, term);
}
