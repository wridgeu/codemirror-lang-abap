<div align="center">

<h1>lezer-abap</h1>

<p>An ABAP grammar for the Lezer parser system.</p>

[![npm](https://img.shields.io/npm/v/lezer-abap)](https://www.npmjs.com/package/lezer-abap)
[![npmx.dev](https://img.shields.io/npm/v/lezer-abap?label=npmx.dev&color=0a0a0a)](https://npmx.dev/package/lezer-abap)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

</div>

A [Lezer](https://lezer.codemirror.net/) grammar for ABAP, structured like `@lezer/javascript`. It
parses block structure and token types, with highlighting tags attached, and works without
CodeMirror. For an editor, use
[`codemirror-lang-abap`](https://www.npmjs.com/package/codemirror-lang-abap). Part of the
[ABAP for CodeMirror 6](https://github.com/wridgeu/codemirror-lang-abap#readme) monorepo.

> [!NOTE]
> This package was primarily written with LLMs ("vibe coded") using speech-to-text during post-surgery recovery.

## Install

```sh
npm install lezer-abap
```

ES modules with TypeScript declarations (`moduleResolution` `bundler`, `node16` or `nodenext`). It depends on
`@lezer/common`, `@lezer/lr` and `@lezer/highlight` 1.x and works with their unpatched releases
(see [the repository's patches](https://github.com/wridgeu/codemirror-lang-abap/blob/main/patches/README.md)).

## Usage

```js
import { parser } from 'lezer-abap';

console.log(parser.parse('IF a = 1.\n  b = 2.\nENDIF.').toString());
// Program(IfBlock(BlockHeader(IF,Identifier,Operator,Number,"."),
//   Statement(Identifier,Operator,Number,"."),ENDIF,"."))
```

`parser` is the package's only export. `lezer-abap/words` exports the lower-case word lists the
tokenizer classifies by, for completion sources and other tools: `KEYWORDS`, `CONTEXT_KEYWORDS`,
`OPERATOR_WORDS`, `TYPES`, `TYPE_POSITION_TYPES`, `FUNCTIONS`, `CONSTANTS`, `SELF`,
`SYSTEM_VARIABLES` and `EVENTS`.

```js
import { KEYWORDS, FUNCTIONS } from 'lezer-abap/words';
```

## Syntax tree

The root is `Program`.

- `Statement`: a flat token run up to `.`, chains included.
- Blocks open with a `BlockHeader` (the keyword and the rest of the opening statement) and end with
  their closing keyword: `ClassBlock`, `InterfaceBlock`, `MethodBlock`, `FormBlock`,
  `FunctionBlock`, `ModuleBlock`, `IfBlock` (`ElseIfBranch`, `ElseBranch`), `CaseBlock`
  (`WhenBranch`), `LoopBlock`, `AtBlock`, `DoBlock`, `WhileBlock`, `TryBlock` (`CatchBranch`,
  `CleanupBranch`), `SelectBlock`, `WithBlock`, `CatchSystemExceptionsBlock`, `ProvideBlock`,
  `OnChangeBlock`, `ChainBlock`, `TestSeamBlock`, `TestInjectionBlock`, `EnhancementBlock`,
  `EnhancementSectionBlock`.
- Procedure and control block bodies hold statements and control blocks only, so a missing
  ENDMETHOD ends at the next METHOD. Class bodies hold methods or `SectionBlock`s (`PUBLIC SECTION`
  and the others, keyword `SectionKeyword`, no closer). Interface bodies hold statements. An
  enhancement outside of a procedure also holds whole procedures, events and classes.
- `EventBlock`: `START-OF-SELECTION`, `AT SELECTION-SCREEN`, `AT LINE-SELECTION`,
  `AT USER-COMMAND`, `AT PFnn`, `GET node [LATE]` and the other report events, and the dynpro flow
  logic events (`PROCESS BEFORE OUTPUT`, ...). No closer; it ends at the next event, procedure,
  class, interface, or EOF (control blocks nest inside).
- `DefineBlock` and `ExecSqlBlock`: opaque token streams up to `END-OF-DEFINITION` / `ENDEXEC`.
- AMDP methods (`METHOD m BY DATABASE PROCEDURE ...`): the SQLScript body is one `SqlScript`
  token up to `ENDMETHOD`. The opening `METHOD` token belongs to the `AmdpMethod` group, even
  when the body is empty.
- `StructBlock` (`BEGIN OF ... END OF`), `ParenGroup`, `BracketGroup`.
- `StringTemplate` with `Interpolation` and `TemplateEscape`. Literal text ends at the line end, as
  in ABAP, so an unclosed template stops there; embedded expressions may span lines.
- `InlineDeclaration` (`DATA(x)`, `FINAL(x)`, `FIELD-SYMBOL(<fs>)`): `DeclarationKeyword` plus
  `VariableDefinition` or `FieldSymbol`. `HostExpression` (`@DATA(x)`, `@( expr )`, `@<fs>`),
  `HostVariable` (`@lv`).
- Selectors: `StructureSelector` (`-` directly after an operand, also before a dynamic component
  `-('COL1')`; `a - b` is a minus), `OffsetSelector` (`+` directly between an operand and its
  offset: `text+2(3)`; `a + 1` is a plus), `InstanceSelector` (`->`), `StaticSelector` (`=>`),
  `InterfaceSelector` (`~`), `Dereference` (`->*`), `AssociationSelector` (`\` in CDS paths:
  `zi_a\_b`, `BY \_child`).
- Words: `Keyword`, `OperatorWord` (`MOD`, `DIV`, ... after an operand; `EQ`, `LT`, ..., and `IN`
  with a range table, after an operand in a condition; `AND`, `OR`, `NOT`, `IS`, `BETWEEN`,
  `EQUIV`), `TypeName` (built-in types; one-letter and DDIC types, and the generic `data` and
  `object`, only in type position), `BuiltinFunction` (only before `(`),
  `BuiltinConstant` (`abap_true`), `Self` (`me`, `super`), `SystemVariable` (`sy`), `Identifier`.
  Block keywords are nodes named after the word (`IF`, `ENDIF`, `END_OF_DEFINITION`).
- A word is an `Identifier`, never a keyword, after a selector or `!`, before `=` (but `OTHERS = 2`
  and template format options such as `{ d DATE = ISO }` stay keywords), after a definition word
  that starts its statement or follows CALL / CREATE (`CLASS load`, `METHOD run`, `CALL METHOD
  get`), before a binary operator (`total + 1`, `ref ?= x`) or a comparison (`name IS INITIAL`,
  `id IN lt`), as the last operand (`x = total.`), alone in a list (`CLEAR: name, key.`,
  `to_upper( name )`), as a declared name (`name TYPE string`, `METHODS: read RETURNING ...`), in
  a list of names (`SORT lt BY name`, `WITH KEY type`, `SELECT id FROM`) and as a RAP or
  parameter name (`IMPORTING keys FOR`, `FAILED failed`). A keyword after TYPE is a `TypeName`
  (`TYPE timestamp`).
- `LineComment` (`"` anywhere, `*` in column 1, `"#EC` pseudo-comments), `SqlComment` (native SQL
  `--` and `/* ... */` inside `ExecSqlBlock`), and `Pragma` (`##X[Y]`).
- `Invalid`: text no statement can hold, skipped like a comment: a `)`, `]` or `}` that closes
  nothing, and characters that start no token (`{`, `;`, a lone `\`, control and non-ASCII
  characters). `MissingClose`: a zero-length node where a period ends a `ParenGroup`,
  `BracketGroup`, `Interpolation` or `InlineDeclaration` that lacks its closing bracket. A Lezer
  error node (`node.type.isError`) stands only at the end of the text, for a statement without its
  period and a block without its END keyword there.

## Highlighting

The parser carries `styleTags` from `@lezer/highlight`, so any highlighter styles it. The main
mappings:

| Nodes                                                        | Tag                                         |
| ------------------------------------------------------------ | ------------------------------------------- |
| Control block words (`IF`, `LOOP`, `TRY`, `SELECT`, ...)     | `controlKeyword`                            |
| Definition words (`CLASS`, `METHOD`, `FORM`, event keywords) | `definitionKeyword`                         |
| `SectionKeyword`                                             | `modifier`                                  |
| `Keyword` / `OperatorWord`                                   | `keyword` / `operatorKeyword`               |
| `TypeName`                                                   | `typeName`                                  |
| `Identifier` / `VariableDefinition`                          | `variableName` / `definition(variableName)` |
| `BuiltinFunction`                                            | `standard(function(variableName))`          |
| `BuiltinConstant`                                            | `bool`                                      |
| `Self`                                                       | `self`                                      |
| `SystemVariable`                                             | `standard(variableName)`                    |
| `FieldSymbol`, `HostVariable`, `MacroParameter`              | `special(variableName)`                     |
| `Number` / `String`, `StringTemplate` / `TemplateEscape`     | `number` / `string` / `escape`              |
| `LineComment` / `SqlComment` / `Pragma`                      | `lineComment` / `comment` / `meta`          |
| `Operator` / selectors                                       | `operator` / `derefOperator`                |
| `Invalid`                                                    | `invalid`                                   |

The full list is in
[`src/highlight.ts`](https://github.com/wridgeu/codemirror-lang-abap/blob/main/packages/lezer-abap/src/highlight.ts).

## Parsing rules

- A block keyword counts only where it opens, branches or closes a block. Elsewhere it is a
  `Keyword`: an `ENDIF.` or `WHEN 1.` without its block is a statement like others.
- Half-typed code ends where the code behind it starts. A block word first on its line ends a
  statement or structure without its period above it, and other text ends an END keyword without
  one. A block without its END keyword ends before a word of a block around it (ENDMETHOD, or a
  CATCH of the TRY around) and before the next procedure, event or class.
- A line of its own with `ENDMETHOD.` or `ENDCLASS.` ends an AMDP SQLScript body, and `ENDEXEC.`
  ends `EXEC SQL`, also inside a quoted text or a comment that is still open there, so none of them
  reaches the code below.
- A period ends its statement whatever is open: brackets, embedded expressions and their string
  template end before it (`MissingClose`), so a missing `)` never reaches the next statement. Text
  that fits nowhere is skipped as `Invalid`. Nothing before the end of the text starts Lezer's error
  recovery, which can drop words and blocks that are right and costs far more than a token, so
  text that is no ABAP parses about as fast as ABAP.
- WHEN, ELSEIF, ELSE, CATCH and CLEANUP open a branch only inside their block; control blocks do
  not open directly in a class or interface; MODULE opens no block in dynpro flow logic (after
  PROCESS), where it calls a module. There these words are keywords.
- A block word on a line of its own inside a statement opens no block when the statement takes it
  there: after or before a word it pairs with (`CALL⏎ METHOD`, `ELSE UNASSIGN`, `SELECTION-SCREEN⏎
  FUNCTION KEY`, `ENHANCEMENT OPTIONS`; the pairs are checked against abaplint's statements), as
  the operand an operator or `AND` / `OR` waits for (`x =⏎ method.`), alone on a line (an exception
  name in `EXCEPTIONS`), or in `FORM ... DEFINITION`.
- AT opens a control level (`AtBlock`) only inside LOOP, also when nested in IF. Inside a SELECT
  loop it is a plain word.
- At a line start, CASE, WHEN and ELSE go on an SQL statement (SELECT, WITH, OPEN CURSOR, UPDATE,
  MODIFY, INSERT, DELETE, MERGE), and WHEN, ELSE and WHILE the open brackets of a constructor
  operator (`COND #(`, `VALUE #( FOR`). A block word followed by `=` is a name (`method = 'GET'.`).
- A SELECT opens a loop (`SelectBlock`, closed by ENDSELECT) unless it has no FROM, is SELECT
  SINGLE, writes into an internal table (INTO / APPENDING [CORRESPONDING FIELDS OF] TABLE) without
  PACKAGE SIZE, or (without PACKAGE SIZE) has an aggregate function in its select list (not a
  window function with OVER) with no GROUP BY and no set operation (`UNION`, `INTERSECT`,
  `EXCEPT`). Only the statement's top
  level counts; subqueries, literals, templates and comments are skipped. WITH follows its main
  query. A statement of more than 10,000 characters is not a loop.
- An incremental parse gives the same tree as a fresh parse. It reuses the statements and blocks of
  the old tree before the changed statement and those behind it that have the same blocks around
  them.

## Limitations

- No syntax check beyond block structure. Use a full parser such as
  [abaplint](https://abaplint.org).
- **Missing periods:** a missing period before `SELECT`, `WITH`, `AT`, `ON`, or a plain statement
  may read both as one statement (rather than splitting them), because ABAP statements freely span
  lines and those words also appear mid-statement.
- **Unclosed opaque blocks:** a `DEFINE` macro or `EXEC SQL` block without its closing keyword
  (`END-OF-DEFINITION.` / `ENDEXEC.`) holds the rest of the text.
- **Unreserved keywords and lexical ambiguities:** ABAP has no reserved words, and `lezer-abap`
  classifies words without symbol tables or DDIC metadata:
  - Rare keywords commonly used as variable names (`CONTEXT_KEYWORDS` in `src/words.ts`, e.g.
    `SIMULATION`, `AUGMENTING`, `RELATING`) read as `Identifier` by policy.
  - Where two readings are both valid ABAP, the common one wins: for example, `line` in `TYPE line
    VALUE ...`, `DEFAULT` in `MAPPING a = DEFAULT b`, `NEW` in `INTO (@a, NEW @b)`, `/` in `ULINE /
    NO-GAP`, and `table` in `INTO table.` read as keywords/syntax rather than names.
  - A variable, component or column named `mod`, `div` or `bit-and` immediately after another name
    (`SORT lt BY a mod`) highlights as `OperatorWord`, as `WITH KEY a = b MOD c` is valid too.
- Node names are the public API (queries, `styleTags`, fold and indent props select by them). Until
  1.0 a minor version may rename or regroup nodes, and the changelog says so; a patch version
  never does. How a statement's tokens are classified (`Keyword` or `Identifier`) may change in any
  version as the word lists improve.

## Development

From the repository root, see the
[root README](https://github.com/wridgeu/codemirror-lang-abap#development). In this package,
`npm run generate` writes `src/parser.ts` from `src/abap.grammar`, and `npm run build` also compiles
`src/` to `dist/`. `npm install` in the repository root generates the parser.

The tokenizer (`src/tokens.ts`) looks each word up in the word lists (`src/words.ts`, with block
term mappings in `src/keywords.ts`) and classifies it by the tokens before it and the text after it.
The tokens before it come from a context tracker (`src/context.ts`), which keeps the open statement
and the open blocks: nothing is read backwards.

- `src/names.ts` tells a keyword from a name that is spelled like one.
- `src/blocks.ts` decides whether a block keyword opens, branches or closes its block, and asks the
  parser (`canShift`) where it fits.
- `src/statement.ts` reads a SELECT / WITH statement ahead, up to 10,000 characters, to tell whether
  it opens a loop.
- `src/symbols.ts` and `src/native-sql.ts` read the tokens that are no words and the bodies that are
  no ABAP, `src/chars.ts` and `src/entries.ts` hold what all of them share.
- `src/index.ts` limits what an incremental parse reuses to what a fresh one would build.

`src/followers.ts` lists, for each keyword, the words abaplint's statements have as keywords right
after it, with the first words of the statements that have the pair when they are few (`OF LINE`
only in SELECTION-SCREEN and TRANSFER); after a keyword, any other keyword reads as a name. It is
generated from abaplint's statement grammar: run `npm run generate:followers` after updating
`@abaplint/core` or the word lists (`npm run test:words` fails while it is out of date).

Changes: [CHANGELOG.md](https://github.com/wridgeu/codemirror-lang-abap/blob/main/packages/lezer-abap/CHANGELOG.md).

## License

[MIT](LICENSE). The word lists derive from the Monaco Editor's ABAP grammar (MIT, Microsoft); see
[NOTICE](NOTICE).

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with
or endorsed by SAP SE.
