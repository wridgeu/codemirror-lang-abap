import { ContextTracker, type InputStream, type LRParser, type Stack } from '@lezer/lr';

import { RBRACE, RBRACKET, RPAREN, fold, isWord } from './chars.ts';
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
  /** The term of the keyword that opened it. */
  opener: number;
  /** The innermost loop, this block included. */
  loop: Loop;
  /** The IN_* bits of this block and of those around it. */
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
 * - `operand`: one ends (a name, a literal, a closed bracket group or a template)
 * - `operator`: one awaits an operand (`=`, `+` after an operand or as a sign, EQ, BIT-NOT, the `{`
 *   of a template)
 * - `type`: the type of a constructor operator or a part of it (`VALUE ty`, `NEW zcl=>ty`, `CONV #`)
 * - `keyword`: a keyword, AND and IS too
 * - `declaration`: DATA, FINAL or FIELD-SYMBOL directly before `(`
 * - `comma`, `colon`, `paren` for `(` and `bracket` for `[`
 * - `other`: a selector, `*` after SELECT, `=` after a keyword, `#`
 */
type Last =
  | 'start'
  | 'operand'
  | 'operator'
  | 'type'
  | 'keyword'
  | 'declaration'
  | 'comma'
  | 'colon'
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

/** The code before a word. Immutable: the parse stacks of error recovery share contexts. */
export interface Context {
  /** The innermost open block. */
  block: Block;
  /** How many structures are open in it (`BEGIN OF`). */
  structures: number;
  last: Last;
  /** The last token's word if it is a keyword, else null. */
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
  /** The statement's first word in lower case, up to a hyphen (`selection`), or ''. */
  first: string;
  /** The context before the colon of a chained statement (`CALL: METHOD a, METHOD b`), or null. */
  chain: Context | null;
  /** The keyword a list of names goes on after (`SORT lt BY path name`), or null: see NAME_AFTER. */
  names: Entry | null;
}

// Keywords after which the next keyword is a name, with the keywords that stay keywords there:
// lists of names (`SORT lt BY name`, `WITH KEY type`, `SELECT id object FROM`) and RAP and
// parameter names (`IMPORTING keys FOR`, `FAILED failed`, `CALL TRANSFORMATION id`).
const NAME_AFTER: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    by: 'database primary grouping case cast',
    key: '',
    components: '',
    comparing: 'all',
    fields: 'of case cast',
    select: 'single distinct from for case cast',
    single: 'distinct from for case cast',
    distinct: 'from case cast',
    importing: 'value reference request',
    failed: 'reported mapped',
    reported: 'failed mapped',
    mapped: 'failed reported',
    result: 'xml failed reported mapped',
    transformation: '',
  }).map(([word, keep]) => [word, wordSet(keep)]),
);
// The ones whose names make a list (`BY path name version`); the others name one word. ABAP SQL
// lists separate the names with commas (`SELECT a, name FROM`), chained statements their items.
const LIST_HEADS = wordSet('by key components comparing fields select single distinct');
const COMMA_HEADS = wordSet('by fields select single distinct');

/** Whether the last token is one of the keywords `words`. */
export const afterKeyword = ({ keyword }: Pick<Context, 'keyword'>, words: ReadonlySet<string>) =>
  keyword !== null && words.has(keyword.word);

/** Whether the keyword `word` after `context` is one more name of a list (NAME_AFTER). */
export const goesOnNames = ({ names }: Context, word: string) =>
  names !== null && !NAME_AFTER.get(names.word)!.has(word);

// `WITH EMPTY KEY` and `WITH DEFAULT KEY` have no components.
const KEYS_WITHOUT_NAMES = wordSet('empty default');

/** The keyword whose list of names goes on after a token: `last` and `keyword` as in `after`. */
function namesAfter(context: Context, last: Last, keyword: Entry | null) {
  const { names } = context;
  if (keyword) {
    if (keyword.word === 'key' && afterKeyword(context, KEYS_WITHOUT_NAMES)) return null;
    return NAME_AFTER.has(keyword.word) ? keyword : null;
  }
  if (!names) return null;
  if (last === 'comma') return COMMA_HEADS.has(names.word) ? names : null;
  return (last === 'operand' || last === 'other') && LIST_HEADS.has(names.word) ? names : null;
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
    names: namesAfter(context, last, keyword),
  };
}

/** The group that opens after `outer` and ends at `close`. */
function openGroup(outer: Context, close: number): Group {
  const around = close === RBRACE ? null : outer.group;
  if (around?.closers.has(close)) return { close, closers: around.closers, outer };
  return { close, closers: new Set([...(around?.closers ?? []), close]), outer };
}

/** The context after the innermost group closes: its template goes on, or a bracket group ends. */
function closed(context: Context): Context {
  const { group } = context;
  if (!group) return after(context, 'operand'); // `)` in a macro body or native SQL
  return group.close === RBRACE ? group.outer : after(group.outer, 'operand');
}

/** The word at the input position in lower case, up to a hyphen, or ''. */
function wordHere(input: InputStream) {
  let word = '';
  for (let c = input.next; isWord(c); c = input.peek(word.length)) {
    word += String.fromCharCode(fold(c));
  }
  return word;
}

/** The table entry of the keyword at the input position, as the tokenizer read it. */
const keywordHere = (input: InputStream) => readKnown(input, readName(input, 0))?.entry ?? null;

/** What a token does to the context, apart from being the last one. */
type Role =
  | Last
  /** `=`, `+`, `*`, ...: an operator after an operand, or a sign after an operator. */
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
    [
      terms.LineComment,
      terms.SqlComment,
      terms.Pragma,
      terms.nameEscape,
      terms.Invalid,
      terms.TemplateEscape,
      terms.structBreak,
    ],
  ],
];

// By term, from the parser's names when the first token is taken: the terms file has no terms for
// punctuation.
let roles: (Role | undefined)[] | null = null;

/**
 * The role of each term. The remaining named terms are keywords; unnamed ones (spaces, template
 * text) have none.
 */
function rolesOf(parser: LRParser) {
  const byTerm = parser.nodeSet.types.map(
    ({ name }): Role | undefined =>
      ROLE_OF_SYMBOL.get(name) ?? (/^[A-Z]/u.test(name) ? 'keyword' : undefined),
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

/** The context after the token with the role `role` at the input position. */
function afterToken(context: Context, role: Exclude<Role, 'close' | 'end'>, input: InputStream) {
  const keyword = role === 'keyword' ? keywordHere(input) : null;
  const isOperand = afterKeyword({ keyword }, SQL_OPERANDS) && SQL_STATEMENTS.has(context.first);
  const next = isOperand
    ? after(context, 'operand')
    : after(context, lastOf(context, role), keyword);
  if (context.last === 'start') next.first = wordHere(input);
  if (role === 'colon' && !context.group) next.chain ??= context;
  return next;
}

/** Whether `close` ends a group: brackets in macro bodies and native SQL are plain tokens, except in templates. */
const groups = ({ block, group }: Context, close: number) =>
  close === RBRACE ||
  group !== null ||
  (block.opener !== terms.DEFINE && block.opener !== terms.EXEC);

/** What the token with the role `role` is to the word after it. */
function lastOf(context: Context, role: Exclude<Role, 'close' | 'end'>): Last {
  if (role === 'expression') return 'operator';
  if (role === 'operand' || role === 'other' || role === 'symbol') {
    const ofType = context.last === 'type' || afterKeyword(context, CONSTRUCTOR_OPERATOR_SET);
    if (ofType) return 'type';
  }
  if (role !== 'symbol') return role;
  // Elsewhere it is no expression operator: `SELECT *`, `DATE = ISO`, `WRITE: /`.
  return context.last === 'operand' || context.last === 'operator' ? 'operator' : 'other';
}

/**
 * Blocks open at most this deep: a block word deeper is a plain word. Lezer cuts its parse stack
 * at about 2,800 states, a block or branch takes one, and the cut builds trees that differ by
 * where it fell (incremental parses differ from fresh ones) or, with nested CASE / WHEN, a tree
 * buffer that iterating throws on.
 */
export const MAX_BLOCK_DEPTH = 1000;

/**
 * What the depth adds to the context hash: nothing, except where blocks in a reused node could
 * reach MAX_BLOCK_DEPTH. index.ts reuses no node of a tree that nests blocks MAX_BLOCK_DEPTH / 2
 * deep, so a node reused no deeper than that stays under the cap, as it did where it was built.
 * Deeper, only a node built at that same depth is reused, not one that blocks pasted above it
 * pushed down.
 */
const hashOfDepth = (depth: number) => (depth > MAX_BLOCK_DEPTH / 2 ? depth : 0);

// Term-indexed lookup tables, sized to hold every exported parser term.
const TERM_TABLE_SIZE = Math.max(...Object.values(terms)) + 1;

// Openers whose block decides how a word inside reads, however deep: the block's mask.
export const IN_PROCEDURE = 1;
export const IN_CASE = 2;
export const IN_IF = 4;
export const IN_TRY = 8;
export const IN_FLOW_LOGIC = 16;
const MASK_OF = new Uint8Array(TERM_TABLE_SIZE);
MASK_OF[terms.METHOD] = IN_PROCEDURE;
MASK_OF[terms.AmdpMethod] = IN_PROCEDURE;
MASK_OF[terms.FORM] = IN_PROCEDURE;
MASK_OF[terms.FUNCTION] = IN_PROCEDURE;
MASK_OF[terms.MODULE] = IN_PROCEDURE;
MASK_OF[terms.CASE] = IN_CASE;
MASK_OF[terms.IF] = IN_IF;
MASK_OF[terms.ON] = IN_IF;
MASK_OF[terms.TRY] = IN_TRY;
MASK_OF[terms.FlowEvent] = IN_FLOW_LOGIC;

// Block and branch nodes by the term that opens them (shifted once, reduced once).
const NODE_OF = new Uint16Array(TERM_TABLE_SIZE);
const NODES = new Uint8Array(TERM_TABLE_SIZE);
for (const [opener, node] of [
  [terms.CLASS, terms.ClassBlock],
  [terms.INTERFACE, terms.InterfaceBlock],
  [terms.SectionKeyword, terms.SectionBlock],
  [terms.METHOD, terms.MethodBlock],
  [terms.AmdpMethod, terms.MethodBlock],
  [terms.FORM, terms.FormBlock],
  [terms.FUNCTION, terms.FunctionBlock],
  [terms.MODULE, terms.ModuleBlock],
  [terms.EventKeyword, terms.EventBlock],
  [terms.FlowEvent, terms.EventBlock],
  [terms.IF, terms.IfBlock],
  [terms.ELSEIF, terms.ElseIfBranch],
  [terms.ELSE, terms.ElseBranch],
  [terms.CASE, terms.CaseBlock],
  [terms.WHEN, terms.WhenBranch],
  [terms.LOOP, terms.LoopBlock],
  [terms.AT, terms.AtBlock],
  [terms.DO, terms.DoBlock],
  [terms.WHILE, terms.WhileBlock],
  [terms.TRY, terms.TryBlock],
  [terms.CATCH, terms.CatchBranch],
  [terms.CLEANUP, terms.CleanupBranch],
  [terms.SELECT, terms.SelectBlock],
  [terms.WITH, terms.WithBlock],
  [terms.CATCH_SYSTEM_EXCEPTIONS, terms.CatchSystemExceptionsBlock],
  [terms.PROVIDE, terms.ProvideBlock],
  [terms.ON, terms.OnChangeBlock],
  [terms.CHAIN, terms.ChainBlock],
  [terms.TEST_SEAM, terms.TestSeamBlock],
  [terms.TEST_INJECTION, terms.TestInjectionBlock],
  [terms.ENHANCEMENT, terms.EnhancementBlock],
  [terms.ENHANCEMENT_SECTION, terms.EnhancementSectionBlock],
  [terms.DEFINE, terms.DefineBlock],
  [terms.EXEC, terms.ExecSqlBlock],
] as const) {
  NODE_OF[opener] = node;
  NODES[node] = 1;
}

/** Whether the token `term` opens a block or branch. */
export const opensBlock = (term: number) => (NODE_OF[term] ?? 0) > 0;

const LOOP_CODE = { loop: 1, sql: 2 } as const;

/** The innermost loop inside a block opened by `opener`. */
function loopIn(parent: Block, opener: number): Loop {
  if (opener === terms.LOOP) return 'loop';
  if (opener === terms.SELECT || opener === terms.WITH) return 'sql';
  return parent.loop;
}

/** The block `opener` opens in `parent`. */
function openBlock(parent: Block, opener: number): Block {
  const loop = loopIn(parent, opener);
  const mask = parent.mask | (MASK_OF[opener] ?? 0);
  const depth = parent.depth + 1;
  const loopCode = loop ? LOOP_CODE[loop] : 0;
  const code = ((opener * 3 + loopCode) * 64 + mask) * 1024 + hashOfDepth(depth);
  // The parser reads a macro body or native SQL as one run of tokens, periods too.
  const opaque = opener === terms.DEFINE || opener === terms.EXEC;
  return { opener, loop, mask, depth, parent, hash: opaque ? Number.NaN : code };
}

// Its hash is not 0, which stands for "none" on a node.
const ROOT: Block = { opener: -1, loop: null, mask: 0, depth: 0, parent: null, hash: -1 };

/** The context at `stack`. */
export const contextOf = (stack: Stack) => stack.context as Context;

/**
 * Keeps the context up to date. Every block opens with its first keyword and closes when its node
 * is reduced.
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
    if (role === 'end') return startIn(context.block, context.structures);
    if (role === 'close') return closed(context);
    // Error recovery inserts tokens that the text does not have, without a length. They open their
    // block or group, but the next word reads by the token before them.
    const inserted = stack.pos === input.pos;
    const next = inserted ? { ...context } : afterToken(context, role, input);
    const close = CLOSE_OF.get(role);
    if (close && groups(context, close)) next.group = openGroup(context, close);
    if (term === terms.BEGIN) next.structures++;
    if (opensBlock(term)) {
      next.block = openBlock(context.block, term);
      next.structures = 0;
    }
    return next;
  },
  reduce(context, term) {
    // The text of a template gives no tokens.
    if (term === terms.StringTemplate) return after(context, 'operand');
    if (term === terms.StructBlock) return { ...context, structures: context.structures - 1 };
    if (!NODES[term]) return context;
    // Error recovery can leave inner blocks open: close up to the block that ends.
    for (let { block } = context; block.parent; block = block.parent) {
      if (NODE_OF[block.opener] === term) return { ...context, block: block.parent, structures: 0 };
    }
    return context;
  },
  reuse(context, node) {
    // A template a statement starts with: its text gives no tokens, so it has the hash there.
    if (node.type.id === terms.StringTemplate) return after(context, 'operand');
    // By name: each opener has its own term for its header, none exported.
    if (node.type.name !== 'BlockHeader') return context;
    // A header has the hash inside its block, which is also the one before it where a block of the
    // same kind is around it. Its first token opens the block.
    const cursor = node.cursor();
    cursor.firstChild();
    return startIn(openBlock(context.block, cursor.type.id));
  },
  hash: ({ last, block, structures }) =>
    last === 'start' && structures === 0 ? block.hash : Number.NaN,
});
