import { ContextTracker, type InputStream, type LRParser, type Stack } from '@lezer/lr';

import { RBRACE, RBRACKET, RPAREN, STAR, isSpace } from './chars.ts';
import { type Entry, readKnown, readName, wordSet } from './entries.ts';
import * as terms from './parser.terms.ts';
import { CONSTRUCTOR_OPERATOR_SET, SQL_STATEMENTS } from './statement.ts';

// What the tokenizer knows of the code before a word: the open blocks, and the open statement token
// by token. Lezer hands every token and node the parser takes to the context tracker below, so a
// word reads by the tokens before it, never by their text read a second time. What a word needs of
// tokens further back, each context carries on: a walk back for each word would take quadratic time.

/** The innermost loop: LOOP (AT control levels allowed directly in it) or a SELECT / WITH loop. */
type Loop = 'loop' | 'sql' | null;

/** An open block or branch. The outermost one stands for the program itself. */
export interface Block {
  /** The term of the keyword that opened it, and where that starts. */
  opener: number;
  from: number;
  /** The innermost loop, this block included. */
  loop: Loop;
  /** The words that this block or one around it takes (BLOCKS), one bit each. */
  mask: number;
  /** Open blocks and branches, this one included. */
  depth: number;
  parent: Block | null;
  /** What a statement in it reads by, as a number (blockContext), or NaN. */
  hash: number;
}

/**
 * What the last token is to the word after it:
 * - `start`: there is none, a statement starts here
 * - `operand`: one ends (a name, a literal, a closed bracket group, a template or the `*` that
 *   stands for all columns)
 * - `operator`: one awaits an operand (`=`, a `+` between operands or as a sign, the `/` of WRITE,
 *   EQ, BIT-NOT, the `{` of a template)
 * - `type`: the type of a constructor operator or a part of it (`VALUE ty`, `NEW zcl=>ty`, `CONV #`)
 * - `keyword`: a keyword, AND and IS too
 * - `declaration`: DATA, FINAL or FIELD-SYMBOL directly before `(`
 * - `chain`: the colon or a comma of a chained statement. What is before the colon goes on: `WRITE:
 *   a, b` is `WRITE a. WRITE b.`, so the rest of the context is the one there
 * - `comma`: another one; `paren` for `(` and `bracket` for `[`
 * - `other`: a selector
 */
type Last =
  | 'start'
  | 'operand'
  | 'operator'
  | 'type'
  | 'keyword'
  | 'declaration'
  | 'chain'
  | 'comma'
  | 'paren'
  | 'bracket'
  | 'other';

/** An open bracket group, or the open embedded expression of a template. */
interface Group {
  /** The character that closes it. */
  close: number;
  /**
   * The characters that close it or a group around it. A closer in a template reaches no bracket
   * outside its embedded expression.
   */
  closers: ReadonlySet<number>;
  /** The context before it. */
  outer: Context;
}

/** The code before a word. Immutable: Lezer's parse stacks share contexts. */
export interface Context {
  /** The innermost open block. */
  block: Block;
  /** How many structures are open in it (`BEGIN OF`). */
  structures: number;
  last: Last;
  /** The last token's word if it is a keyword, else null; in a chain, the one before the colon. */
  keyword: Entry | null;
  /**
   * The context before the last token, null at the start of a statement. A closed bracket group is
   * one token (`f( a )` is `f` and an operand), and so is a template.
   */
  before: Context | null;
  /**
   * The context before the expression that the last token is in (`a + lo->m( b )`, `VALUE ty( )`),
   * null if it is in none.
   */
  expression: Context | null;
  /** The innermost open bracket group or embedded expression. */
  group: Group | null;
  /** The keyword the statement starts with in lower case, or ''. */
  first: string;
  /** The context before the colon of a chained statement (`CALL: METHOD a, METHOD b`), or null. */
  chain: Context | null;
  /** The keyword a list of names goes on after (`SORT lt BY path name`), or null: see LIST_HEADS. */
  names: Entry | null;
}

// Keywords that head a list of names without commas: `SORT lt BY path name`, `WITH KEY type id`,
// `SELECT id object FROM`.
const LIST_HEADS = wordSet('by key components comparing fields select single distinct');

/** Whether the last token is one of the keywords `words`. */
export const afterKeyword = ({ keyword }: Pick<Context, 'keyword'>, words: ReadonlySet<string>) =>
  keyword !== null && words.has(keyword.word);

// Before a head without names: `WITH EMPTY KEY`, `ORDER BY PRIMARY KEY`, `TRANSPORTING NO FIELDS`.
const WITHOUT_NAMES = wordSet('empty default primary no all');

/** The keyword whose list of names goes on after a token, `keyword` if it is one: up to the next. */
function namesAfter(context: Context, keyword: Entry | null) {
  if (!keyword) return context.names;
  const isHead = LIST_HEADS.has(keyword.word) && !afterKeyword(context, WITHOUT_NAMES);
  return isHead ? keyword : null;
}

/** The context at the start of a statement in `block`, in a structure if `structures` are open. */
const startIn = (block: Block, structures = 0): Context => ({
  block,
  structures,
  last: 'start',
  keyword: null,
  before: null,
  expression: null,
  group: null,
  first: '',
  chain: null,
  names: null,
});

const IN_EXPRESSION: ReadonlySet<Last> = new Set(['operand', 'operator', 'type', 'other']);

/** The context after a token that is `last` to the next word; `keyword` is its word, if it is one. */
function after(context: Context, last: Last, keyword: Entry | null = null): Context {
  const { block, structures, group, first, chain } = context;
  const inExpression = keyword
    ? CONSTRUCTOR_OPERATOR_SET.has(keyword.word)
    : IN_EXPRESSION.has(last);
  return {
    block,
    structures,
    last,
    keyword,
    before: context,
    expression: inExpression ? (context.expression ?? context) : null,
    group,
    first,
    chain,
    names: namesAfter(context, keyword),
  };
}

/** The group that opens after `outer` and ends at `close`. */
function openGroup(outer: Context, close: number): Group {
  const around = close === RBRACE ? undefined : outer.group?.closers;
  return { close, closers: new Set(around).add(close), outer };
}

/**
 * The context after the innermost group closes: it is an operand. A macro body can close a group it
 * did not open.
 */
const closed = (context: Context) => after(context.group?.outer ?? context, 'operand');

/** The table entry of the keyword at the input position: the tokenizer reads known words as such. */
const keywordHere = (input: InputStream) => readKnown(input, readName(input, 0))!.entry;

/** What a token does to the context, apart from being the last one. */
type Role =
  | Last
  | 'colon'
  /** `=`, `+`, `*`, ...: an operator or a sign, or all columns. */
  | 'symbol'
  /** `{` in a template. */
  | 'expression'
  /** Ends the innermost bracket group or embedded expression. */
  | 'close'
  /** Ends the statement. */
  | 'end';

const ROLE_OF_SYMBOL: ReadonlyMap<string, Role> = new Map([
  ['.', 'end'],
  [',', 'comma'],
  [':', 'colon'],
  ['(', 'paren'],
  ['[', 'bracket'],
  [')', 'close'],
  [']', 'close'],
]);
const TERMS_OF_ROLE: readonly (readonly [Role | undefined, readonly number[]])[] = [
  [
    'operand',
    [
      terms.Identifier,
      terms.TypeName,
      terms.BuiltinFunction,
      terms.BuiltinConstant,
      terms.Self,
      terms.SystemVariable,
      terms.VariableDefinition,
      terms.HostVariable,
      terms.FieldSymbol,
      terms.Number,
      terms.String,
      terms.SqlString,
      terms.Dereference,
      terms.OperandEnd,
    ],
  ],
  [
    'other',
    [
      terms.StructureSelector,
      terms.OffsetSelector,
      terms.InstanceSelector,
      terms.StaticSelector,
      terms.InterfaceSelector,
      terms.AssociationSelector,
      terms.HostMarker,
      terms.MacroParameter,
    ],
  ],
  ['operator', [terms.OperatorWord]],
  ['symbol', [terms.Operator]],
  ['declaration', [terms.DeclarationKeyword]],
  ['expression', [terms.InterpolationStart]],
  ['close', [terms.InterpolationEnd, terms.MissingClose]],
  ['end', [terms.implicitPeriod, terms.blockEnd, terms.SqlScript]],
  // Not part of the statement, or no token of it: the last one stays.
  [
    undefined,
    [terms.LineComment, terms.SqlComment, terms.Pragma, terms.Invalid, terms.TemplateEscape],
  ],
];

// By term, from the parser's names when the first token is taken: the terms file has no terms for
// punctuation.
let roles: (Role | undefined)[] | null = null;

/**
 * The role of each term. The remaining named terms are keywords; unnamed ones (spaces, template
 * text, the `!` before a name, the end of a structure without its END) have none.
 */
function rolesOf(parser: LRParser) {
  const byTerm = parser.nodeSet.types.map(
    ({ name }): Role | undefined => ROLE_OF_SYMBOL.get(name) ?? (name ? 'keyword' : undefined),
  );
  for (const [role, list] of TERMS_OF_ROLE) for (const term of list) byTerm[term] = role;
  return byTerm;
}

/** The closing character of the group a token opens, by its role. */
const CLOSE_OF: ReadonlyMap<Role, number> = new Map([
  ['paren', RPAREN],
  ['bracket', RBRACKET],
  ['expression', RBRACE],
]);

// Keywords that end an operand in ABAP SQL: `CASE a WHEN 1 THEN NULL END EQ 2`.
const SQL_OPERANDS = wordSet('end null');

/**
 * The keyword the statement starts with if the keyword `word` goes on it: the one before `word` if
 * that follows an operand and only its own statement has the two, so a period is missing (`WRITE
 * a⏎ READ TABLE lt`).
 */
export function firstBefore({ first, keyword, before }: Context, word: string) {
  const statements = before?.last === 'operand' ? keyword?.followers?.get(word) : null;
  const isAnother = statements?.includes(keyword!.word) && !statements.includes(first);
  return isAnother ? keyword!.word : first;
}

/** The context where an item of a chained statement starts: it goes on after `head`. */
const startOfItem = ({ block, structures }: Context, head: Context): Context => ({
  ...head,
  block,
  structures,
  last: 'chain',
  chain: head,
});

/** The context after the token with the role `role` from the input position to the offset `end`. */
function afterToken(
  context: Context,
  role: Exclude<Role, 'close' | 'end'>,
  input: InputStream,
  end: number,
): Context {
  const { chain, group } = context;
  if (role === 'colon') return startOfItem(context, chain ?? context);
  // Not a comma in brackets that the item opened: `WRITE: f( a, b ), c`.
  if (role === 'comma' && chain && chain.group === group) return startOfItem(context, chain);
  const keyword = role === 'keyword' ? keywordHere(input) : null;
  const isOperand = afterKeyword({ keyword }, SQL_OPERANDS) && SQL_STATEMENTS.has(context.first);
  const next = isOperand
    ? after(context, 'operand')
    : after(context, lastOf(context, role, input, end), keyword);
  if (context.last === 'start') next.first = keyword?.word ?? '';
  else if (keyword) next.first = firstBefore(context, keyword.word);
  return next;
}

/** What the token of afterToken is to the word after it. */
function lastOf(
  context: Context,
  role: Exclude<Role, 'colon' | 'close' | 'end'>,
  input: InputStream,
  end: number,
): Last {
  if (role === 'expression') return 'operator';
  if (role === 'operand' || role === 'other' || role === 'symbol') {
    const ofType = context.last === 'type' || afterKeyword(context, CONSTRUCTOR_OPERATOR_SET);
    // `(` stands directly after a type: `VALUE ty( )`, not `DATA a VALUE b LIKE c`.
    const isValue = isSpace(input.peek(end));
    if (ofType && !isValue) return 'type';
  }
  if (role !== 'symbol') return role;
  const isAllColumns = input.next === STAR && context.last !== 'operand'; // `SELECT *`
  return isAllColumns ? 'operand' : 'operator';
}

/**
 * Blocks open at most this deep: a block word deeper is a plain word. Lezer cuts its parse stack
 * at about 2,800 states, a block or branch takes one, and the cut builds trees that differ by
 * where it fell (incremental parses differ from fresh ones) or, with nested CASE / WHEN, a tree
 * buffer that iterating throws on.
 */
export const MAX_BLOCK_DEPTH = 1000;

/**
 * The blocks and branches: the term that opens each (shifted once), its node (reduced once), and
 * the block words that belong to it further on: its branches, its END keyword, and MODULE in flow
 * logic, where it calls a module.
 */
const BLOCKS: readonly (readonly [opener: number, node: number, ...words: number[]])[] = [
  [terms.CLASS, terms.ClassBlock, terms.ENDCLASS],
  [terms.INTERFACE, terms.InterfaceBlock, terms.ENDINTERFACE],
  [terms.SectionKeyword, terms.SectionBlock],
  [terms.METHOD, terms.MethodBlock, terms.ENDMETHOD],
  [terms.AmdpMethod, terms.MethodBlock, terms.ENDMETHOD],
  [terms.FORM, terms.FormBlock, terms.ENDFORM],
  [terms.FUNCTION, terms.FunctionBlock, terms.ENDFUNCTION],
  [terms.MODULE, terms.ModuleBlock, terms.ENDMODULE],
  [terms.EventKeyword, terms.EventBlock],
  [terms.FlowEvent, terms.EventBlock, terms.MODULE],
  [terms.IF, terms.IfBlock, terms.ELSEIF, terms.ELSE, terms.ENDIF],
  [terms.ELSEIF, terms.ElseIfBranch],
  [terms.ELSE, terms.ElseBranch],
  [terms.CASE, terms.CaseBlock, terms.WHEN, terms.ENDCASE],
  [terms.WHEN, terms.WhenBranch],
  [terms.LOOP, terms.LoopBlock, terms.ENDLOOP],
  [terms.AT, terms.AtBlock, terms.ENDAT],
  [terms.DO, terms.DoBlock, terms.ENDDO],
  [terms.WHILE, terms.WhileBlock, terms.ENDWHILE],
  [terms.TRY, terms.TryBlock, terms.CATCH, terms.CLEANUP, terms.ENDTRY],
  [terms.CATCH, terms.CatchBranch],
  [terms.CLEANUP, terms.CleanupBranch],
  [terms.SELECT, terms.SelectBlock, terms.ENDSELECT],
  [terms.WITH, terms.WithBlock, terms.ENDWITH],
  [terms.CATCH_SYSTEM_EXCEPTIONS, terms.CatchSystemExceptionsBlock, terms.ENDCATCH],
  [terms.PROVIDE, terms.ProvideBlock, terms.ENDPROVIDE],
  [terms.ON, terms.OnChangeBlock, terms.ELSE, terms.ENDON],
  [terms.CHAIN, terms.ChainBlock, terms.ENDCHAIN],
  [terms.TEST_SEAM, terms.TestSeamBlock, terms.END_TEST_SEAM],
  [terms.TEST_INJECTION, terms.TestInjectionBlock, terms.END_TEST_INJECTION],
  [terms.ENHANCEMENT, terms.EnhancementBlock, terms.ENDENHANCEMENT],
  [terms.ENHANCEMENT_SECTION, terms.EnhancementSectionBlock, terms.END_ENHANCEMENT_SECTION],
  [terms.DEFINE, terms.DefineBlock, terms.END_OF_DEFINITION],
  [terms.EXEC, terms.ExecSqlBlock, terms.ENDEXEC],
];
const NODES: ReadonlySet<number> = new Set(BLOCKS.map(([, node]) => node));

// A bit for each word (31 of them, as many as a number has room for), and those of each opener.
const BIT_OF: ReadonlyMap<number, number> = new Map(
  [...new Set(BLOCKS.flatMap(([, , ...words]) => words))].map((word, i) => [word, 1 << i]),
);
const MASK_OF: ReadonlyMap<number, number> = new Map(
  BLOCKS.map(([opener, , ...words]) => [
    opener,
    words.reduce((mask, word) => mask | BIT_OF.get(word)!, 0),
  ]),
);

/** Whether the token `term` opens a block or branch. */
export const opensBlock = (term: number) => MASK_OF.has(term);

/** Whether `term` belongs to a block opened before it: a branch or an END keyword. */
export const goesOnBlock = (term: number) => BIT_OF.has(term) && term !== terms.MODULE;

/** Whether `block` or one around it takes the word `term`, however deep: ENDIF and ELSE in an IF. */
export const takes = ({ mask }: Block, term: number) => (mask & (BIT_OF.get(term) ?? 0)) !== 0;

const LOOP_CODE = { loop: 1, sql: 2 } as const;

/** The innermost loop inside a block opened by `opener`. */
function loopIn(parent: Block, opener: number): Loop {
  if (opener === terms.LOOP) return 'loop';
  if (opener === terms.SELECT || opener === terms.WITH) return 'sql';
  return parent.loop;
}

/** The block that the keyword `opener` at the position `from` opens in `parent`. */
function openBlock(parent: Block, opener: number, from: number): Block {
  const loop = loopIn(parent, opener);
  const mask = parent.mask | MASK_OF.get(opener)!;
  const depth = parent.depth + 1;
  const loopCode = loop ? LOOP_CODE[loop] : 0;
  // With the depth: a node reused in deeper blocks could reach MAX_BLOCK_DEPTH.
  const code = ((opener * 3 + loopCode) * 1024 + depth) * 2 ** 32 + mask;
  // The parser reads a macro body or native SQL as one run of tokens, periods too. The deepest
  // block has the hash of its own header, which opens none in it (see `reuse`).
  const isOpaque = opener === terms.DEFINE || opener === terms.EXEC;
  const hash = isOpaque || depth === MAX_BLOCK_DEPTH ? Number.NaN : code;
  return { opener, from, loop, mask, depth, parent, hash };
}

// Its hash is not 0, which stands for "none" on a node.
const ROOT: Block = {
  opener: -1,
  from: -1,
  loop: null,
  mask: 0,
  depth: 0,
  parent: null,
  hash: -1,
};

/** The context at `stack`. */
export const contextOf = (stack: Stack) => stack.context as Context;

/**
 * Keeps the context up to date. Every block opens with its first keyword and closes with its END
 * keyword; one without it (a branch, a section, an event, a half-typed block) when its node ends.
 *
 * An incremental parse reuses a node where the context's hash is the one Lezer keeps on the node:
 * where it ends, or, on a part of a long run of tokens, where it starts. Between the parser's
 * statements the hash tells how the blocks around make a statement read (WHEN, ELSE, CATCH, AT, an
 * implicit period). Elsewhere it is NaN, which equals nothing: a token inside a statement, a
 * structure or a macro body reads by the ones before it. So only whole statements and blocks are
 * reused, which leave the context as it was, and two nodes whose tokens would have changed it
 * (see `reuse`).
 */
export const blockContext: ContextTracker<Context> = new ContextTracker<Context>({
  start: startIn(ROOT),
  shift(context, term, stack, input) {
    roles ??= rolesOf(stack.parser);
    const role = roles[term];
    if (!role) return context;
    if (term === terms.blockEnd) return startIn(context.block.parent!);
    if (role === 'end') return startIn(context.block, context.structures);
    if (role === 'close') return closed(context);
    // Error recovery tries tokens that the text does not have, but only at its end.
    if (stack.pos === input.pos) return context;
    const next = afterToken(context, role, input, stack.pos - input.pos);
    const close = CLOSE_OF.get(role);
    if (close) next.group = openGroup(context, close);
    if (term === terms.BEGIN) next.structures++;
    if (opensBlock(term)) {
      next.block = openBlock(context.block, term, input.pos);
      next.structures = 0;
    } else if (BIT_OF.has(term)) next.block = context.block.parent!; // an END keyword
    return next;
  },
  reduce(context, term, _stack, input) {
    // The text of a template gives no tokens.
    if (term === terms.StringTemplate) return after(context, 'operand');
    if (term === terms.StructBlock) return { ...context, structures: context.structures - 1 };
    // Where the block still is the innermost one, no END keyword closed it.
    const isOpen = NODES.has(term) && context.block.from === input.pos;
    return isOpen ? startIn(context.block.parent!) : context;
  },
  reuse(context, node, _stack, input) {
    // A template a statement starts with: its text gives no tokens, so it has the hash there.
    if (node.type.id === terms.StringTemplate) return after(context, 'operand');
    // By name: each opener has its own term for its header, none exported.
    if (node.type.name !== 'BlockHeader') return context;
    // A header has the hash inside its block, which is also the one before it where a block of the
    // same kind is around it. Its first token opens the block.
    const cursor = node.cursor();
    cursor.firstChild();
    return startIn(openBlock(context.block, cursor.type.id, input.pos));
  },
  hash: ({ last, block, structures }) =>
    last === 'start' && structures === 0 ? block.hash : Number.NaN,
});
