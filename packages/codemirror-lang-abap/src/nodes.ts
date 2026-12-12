// The categories of lezer-abap's syntax nodes the editor features read, by node name, defined
// once: scope.ts, resolve.ts and pretty.ts read the tree through them, and a test checks each
// name against the parser's node types, so a renamed node fails there and not silently here.

/**
 * Keyword nodes: plain and operator keywords, event, section and declaration keywords, and the
 * block keywords, which are named after their word (IF, ENDIF, END_OF_DEFINITION).
 */
export const KEYWORD =
  /^(?:Keyword|OperatorWord|EventKeyword|SectionKeyword|DeclarationKeyword|[A-Z][A-Z_]*)$/u;

/** Nodes that hold a declared name (`PARAMETERS p(10)` reads `p` as a TypeName). */
export const NAMES = new Set(['Identifier', 'TypeName', 'FieldSymbol']);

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

/** Where the name in a name token starts: past the `@` of a host variable (`@lv`). */
export const nameFrom = (node: { name: string; from: number }): number =>
  node.from + (node.name === 'HostVariable' ? 1 : 0);

/** Blocks whose declarations are local: offered and found only inside the same block. */
export const PROCEDURES = new Set(['MethodBlock', 'FormBlock', 'FunctionBlock', 'ModuleBlock']);

/** Class and interface definitions (and implementations): their declarations are members. */
export const DEFINITIONS = new Set(['ClassBlock', 'InterfaceBlock']);
