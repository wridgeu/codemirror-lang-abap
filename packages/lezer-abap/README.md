# lezer-abap

An ABAP grammar for the [Lezer](https://lezer.codemirror.net/) parser system, written like
`@lezer/javascript`. Private to this repository for now; planned for npm under the unscoped community
name `lezer-abap` (`@lezer/*` is reserved for official packages). ESM only.

```js
import { parser } from 'lezer-abap';
console.log(parser.parse('IF a = 1.\n  b = 2.\nENDIF.').toString());
```

`lezer-abap/words` exports the word lists the tokenizer classifies by (`KEYWORDS`, `TYPES`,
`FUNCTIONS`, ...), lower case, for completion sources and other tools.

## Tree

- `Statement`: a flat token run up to `.` (chains included). Each block opens with a
  `BlockHeader` (its keyword plus the rest of the opening statement) and ends with its closer.
  Procedure and control block bodies hold statements and control blocks only (a missing ENDMETHOD
  ends at the next METHOD); class bodies hold methods or `SectionBlock`s (`PUBLIC SECTION` and the
  other sections, keyword `SectionKeyword`, no closer); interface bodies hold statements:
  `ClassBlock`, `InterfaceBlock`, `MethodBlock`, `FormBlock`, `FunctionBlock`, `ModuleBlock`,
  `IfBlock` (`ElseIfBranch`, `ElseBranch`), `CaseBlock` (`WhenBranch`), `LoopBlock`, `AtBlock`,
  `DoBlock`, `WhileBlock`, `TryBlock` (`CatchBranch`, `CleanupBranch`), `SelectBlock`, `WithBlock`,
  `CatchSystemExceptionsBlock`, `ProvideBlock`, `OnChangeBlock`, `ChainBlock`, `TestSeamBlock`,
  `TestInjectionBlock`, `EnhancementBlock`, `EnhancementSectionBlock`.
- `EventBlock`: `START-OF-SELECTION`, `AT SELECTION-SCREEN`, `AT LINE-SELECTION`, `AT USER-COMMAND`,
  `AT PFnn` and the other report events have no closer and end at the next event or block.
- `DefineBlock` and `ExecSqlBlock`: opaque token streams up to `END-OF-DEFINITION` / `ENDEXEC`.
- `StructBlock` (`BEGIN OF ... END OF`), `ParenGroup`, `BracketGroup`, `StringTemplate`
  (`Interpolation`, `TemplateEscape`; literal text ends at the line end, as in ABAP, so an unclosed
  template stops there; embedded expressions may span lines).
- `InlineDeclaration` (`DATA(x)`, `FINAL(x)`, `FIELD-SYMBOL(<fs>)`: `DeclarationKeyword` plus
  `VariableDefinition` or `FieldSymbol`), `HostExpression` (`@DATA(x)`, `@( expr )`), `HostVariable`.
- Selectors are their own tokens: `StructureSelector` (`-`, only without spaces after an operand;
  `a - b` is a minus), `InstanceSelector` (`->`), `StaticSelector` (`=>`), `InterfaceSelector` (`~`),
  `Dereference` (`->*`), `AssociationSelector` (`\` in CDS path expressions: `zi_a\_b`,
  `BY \_child`). A word after a selector, after `!`, in front of `=` or after a definition
  word (`CLASS load`, `METHOD run`) is an `Identifier`, never a keyword.
- A keyword-named variable inside an expression is an `Identifier`: before a binary operator
  (`total + 1`, `count > 0`, `text && x`, `ref ?= x`), as the last operand (`x = total.`) and as a
  chained declaration's name (`DATA: if TYPE i,`).
- Words: `Keyword`, `OperatorWord` (`EQ`, `AND`, ... after an operand), `TypeName` (built-in types;
  one-letter and DDIC types only in type position), `BuiltinFunction` (only before `(`),
  `BuiltinConstant` (`abap_true`), `Self` (`me`, `super`), `SystemVariable` (`sy`), `Identifier`.
- `LineComment` (`"` anywhere, `*` in column 1, `"#EC` pseudo-comments) and `Pragma` (`##X[Y]`).

## Rules

- Block keywords count where the parser can use them (contextual tokenizer); a block word first on
  its line ends a half-typed statement or structure above it, so error recovery stays local.
- AT opens a control level (`AtBlock`) only inside LOOP, also nested in IF; inside a SELECT loop it is
  a plain word.
- CASE, WHEN and ELSE at a line start inside an SQL statement (SELECT, WITH, OPEN CURSOR, UPDATE,
  MODIFY, INSERT, DELETE) or after an unclosed `CASE` belong to an SQL CASE expression, as do those
  more than 4000 characters into a statement without its period. A block word followed by `=` is a
  name (`method = 'GET'.`).
- A SELECT opens a loop (`SelectBlock`, needs ENDSELECT) unless: it has no FROM (not a SELECT
  statement); it is SELECT SINGLE; its target is an internal table (INTO / APPENDING
  [CORRESPONDING FIELDS OF] TABLE) without PACKAGE SIZE; or its select list (old form before
  FROM / INTO, new form after FIELDS) holds an aggregate function (not a window function with OVER)
  and there is no GROUP BY. Only
  the top level of the statement counts: subqueries, literals, templates and comments are skipped.
  WITH follows the rule for its main query. Look-ahead is bounded (4000 characters per statement); a
  longer statement counts as no loop.
- It does not check ABAP syntax beyond block structure; use a full parser such as abaplint for that.

## Stability

Node names (the names listed above) are the public API: queries, `styleTags` and fold or indent
props select by them. Until 1.0 a minor version may rename or regroup nodes, and the changelog says
so; a patch version never does. The way a statement's tokens are split (which word is a `Keyword`
and which an `Identifier`) may change in any version, as the word lists improve.

## Development

Requires Node.js 24 or later for development. The package is written in TypeScript:
`npm run generate` writes the parser (`src/parser.ts`) from `src/abap.grammar`, `npm run build`
also compiles `src/` to `dist/`, which the package exports. `prepare` generates the parser, so
an install from git works too. `npm test` runs the Lezer `fileTests` corpus in `test/*.txt`, the
fast-check property tests in `test/properties.test.ts` and the export checks. The repository README covers mutation testing.

The tokenizer (`src/tokens.ts`) reads every word: it looks words up in the keyword tables,
classifies them from the text around them, and asks the parser (`canShift`) where a block keyword
fits. `src/statement.ts` reads a whole SELECT / WITH statement for the SELECT loop rule and the
open statement before a line-start CASE / WHEN / ELSE; `src/chars.ts` holds the character codes and
line helpers both share; `src/words.ts` the word lists. Look-ahead and look-behind are bounded, so
pathological input still parses in time close to linear.

The word lists derive from the Monaco Editor's ABAP grammar (MIT, Microsoft); see `NOTICE`.

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with
or endorsed by SAP SE.
