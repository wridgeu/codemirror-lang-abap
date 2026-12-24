// The categories of lezer-abap's syntax nodes the editor features read, by node name, defined
// once: scope.ts, resolve.ts and pretty.ts read the tree through them, and a test checks each
// name against the parser's node types, so a renamed node fails there and not silently here.
import type { LRParser } from '@lezer/lr';

/**
 * Keyword nodes: plain and operator keywords, event, section and declaration keywords, and the
 * block keywords, which are named after their word (IF, ENDIF, END_OF_DEFINITION).
 */
export const KEYWORD =
  /^(?:Keyword|OperatorWord|EventKeyword|SectionKeyword|DeclarationKeyword|[A-Z][A-Z_]*)$/u;

/** Nodes that hold a declared name (`PARAMETERS p(10)` reads `p` as a TypeName). */
export const NAMES = new Set(['Identifier', 'TypeName', 'FieldSymbol']);

/** Whether `node` is a top-level statement container (`Statement` or `BlockHeader`). */
export const isStatementNode = (node: { name: string }): boolean =>
  node.name === 'Statement' || node.name === 'BlockHeader';

/** Selectors. */
export const SELECTORS = new Set([
  'StructureSelector',
  'InstanceSelector',
  'StaticSelector',
  'InterfaceSelector',
  'Dereference',
]);

/**
 * The tokens of a chain of names and selectors: `lo->ms-c1`, `lcl=>ty`, `me->mv`, `lr->*-comp`,
 * `@ls-comp` in ABAP SQL.
 */
export const CHAIN = new Set([...NAMES, 'Self', 'HostVariable', ...SELECTORS]);

/** Tokens that name what a document declares, where it is declared or used: `@lv` in ABAP SQL too. */
export const NAME_TOKENS = new Set([
  'Identifier',
  'VariableDefinition',
  'FieldSymbol',
  'HostVariable',
]);

/** Where the name in a name token starts: past the `@` or `@!` of a host variable (`@lv`, `@!lv`). */
export const nameFrom = (
  node: { name: string; from: number },
  doc?: { sliceString(from: number, to: number): string },
): number => {
  if (node.name !== 'HostVariable') return node.from;
  return node.from + (doc?.sliceString(node.from + 1, node.from + 2) === '!' ? 2 : 1);
};

/** Blocks whose declarations are local: offered and found only inside the same block. */
export const PROCEDURES = new Set(['MethodBlock', 'FormBlock', 'FunctionBlock', 'ModuleBlock']);

/** Class and interface definitions (and implementations): their declarations are members. */
export const DEFINITIONS = new Set(['ClassBlock', 'InterfaceBlock']);

/** Constructor operators: the name a call's parentheses follow names a type (`VALUE t( )`). */
export const CONSTRUCTORS = new Set(
  'new value conv cast corresponding ref exact reduce filter cond switch'.split(' '),
);

// LRParser.configure copies the parser with Object.assign onto a new object, which V8 keeps in
// dictionary mode, and every parse step reads the parser's fields. A copy made inside a
// constructor stays in fast mode and parses about a third faster (measured 10.6 against 14.8 ms
// for 2000 lines).
function FastCopy(this: object, source: object): void {
  Object.assign(this, source);
}

/** Returns a fast-mode copy of a configured LRParser. */
export function fastCopyParser(parser: LRParser): LRParser {
  return Reflect.construct(FastCopy, [parser], parser.constructor);
}

/** Last span starting at or before pos. Each sorted list includes the scope start. */
export function spanAt<T extends { from: number }>(branches: readonly T[], pos: number): T {
  let lo = 0;
  let hi = branches.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (branches[mid]!.from <= pos) lo = mid;
    else hi = mid - 1;
  }
  return branches[lo]!;
}
