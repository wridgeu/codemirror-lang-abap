<div align="center">

<h1>codemirror-lang-abap</h1>

<p>ABAP language support for CodeMirror 6.</p>

[![npm](https://img.shields.io/npm/v/codemirror-lang-abap)](https://www.npmjs.com/package/codemirror-lang-abap)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![ESM and CommonJS](https://img.shields.io/badge/module-ESM%20%2B%20CJS-F7DF1E)](#install)

</div>

Highlighting, folding, indentation, keyword-pair matching and completion for ABAP in
[CodeMirror 6](https://codemirror.net/), built on the [`lezer-abap`](../lezer-abap) grammar and
structured like `@codemirror/lang-javascript`. Part of the
[ABAP for CodeMirror 6](../../README.md) monorepo.

## Install

```sh
npm install codemirror-lang-abap
```

ES modules and CommonJS (`require`), each with TypeScript declarations. Not on npm yet (0.1.0 is unreleased).

## Usage

```js
import { EditorView, basicSetup } from 'codemirror';
import { abap } from 'codemirror-lang-abap';

new EditorView({
  doc: 'METHOD run.\n  IF a = 1.\n    b = 2.\n  ENDIF.\nENDMETHOD.',
  extensions: [basicSetup, abap()],
  parent: document.body,
});
```

`basicSetup` already includes the fold gutter, bracket matching and the completion UI. With a
smaller setup, add `foldGutter()`, `bracketMatching()` and `autocompletion()` yourself.

## API

| Export                  | Type                    | What it is                                                         |
| ----------------------- | ----------------------- | ------------------------------------------------------------------ |
| `abap()`                | `LanguageSupport`       | `abapLanguage` plus `abapCompletion`. Add this to an editor.       |
| `abapLanguage`          | `LRLanguage`            | The language without completion.                                   |
| `abapCompletion`        | `CompletionSource`      | The completion source `abap()` registers.                          |
| `abapSnippets`          | `readonly Completion[]` | The block snippets `abapCompletion` offers.                        |
| `prettyPrint(options?)` | `StateCommand`          | Formats the document as SAP's pretty printer; see below.           |
| `abapOutline(state)`    | `AbapOutlineEntry[]`    | The document's classes, methods, procedures and events; see below. |
| `abapOccurrences()`     | `Extension`             | Highlights the occurrences of the name at the cursor in its scope. |
| `abapHover()`           | `Extension`             | Shows the declaration line of the name under the pointer.          |

To use your own completion source, register it next to the language:

```js
import { completeFromList } from '@codemirror/autocomplete';
import { abapLanguage, abapSnippets } from 'codemirror-lang-abap';

const extensions = [
  abapLanguage,
  abapLanguage.data.of({ autocomplete: completeFromList(abapSnippets) }),
];
```

### Language lists and Markdown code blocks

`codemirror-lang-abap/description` exports `abapDescription`, a `LanguageDescription` (name
`ABAP`, alias `abap`, extension `.abap`) that loads the package only when it is first needed. Add
it to a language list such as `@codemirror/language-data`, or to Markdown's code languages so
` ```abap ` blocks are highlighted:

```js
import { markdown } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { abapDescription } from 'codemirror-lang-abap/description';

const extensions = [markdown({ codeLanguages: [...languages, abapDescription] })];
```

### Linting with abaplint

`codemirror-lang-abap/lint` exports `abapLinter(abaplint, config?)`, a lint source for
[`@codemirror/lint`](https://github.com/codemirror/lint) that checks the document with
[abaplint](https://abaplint.org): syntax errors, undefined names and abaplint's style rules, each
diagnostic with its range, severity and rule (`source`: `abaplint:check_syntax`). As with
`@codemirror/lang-javascript`'s `esLint`, you pass the `@abaplint/core` module in; it is not a
dependency of this package, so the default bundle does not grow.

```js
import * as abaplint from '@abaplint/core';
import { linter, lintGutter } from '@codemirror/lint';
import { abapLinter } from 'codemirror-lang-abap/lint';

const extensions = [
  abap(),
  lintGutter(),
  linter(abapLinter(abaplint, { config: { rules: { check_syntax: true, keyword_case: true } } })),
];
```

- `config`: abaplint configuration (`abaplint.json` contents). Its top-level keys replace those of
  abaplint's defaults, so `{ rules: {...} }` alone picks the rules and
  `{ syntax: { version: 'Cloud' } }` the ABAP version. Without it all of abaplint's default rules
  run.
- `filename`: the name abaplint reads the document under (default `zcode.prog.abap`). abaplint
  takes the object type and name from it: a global class needs `zcl_name.clas.abap`.

`@abaplint/core` is large; load it with a dynamic `import()` if the editor should
start without it.

### Native SQL and AMDP bodies

`codemirror-lang-abap/sql` exports `abapWithSql(sql)`: `abap()` with the native SQL between
`EXEC SQL.` and `ENDEXEC` and the SQLScript body of AMDP methods (`METHOD m BY DATABASE
PROCEDURE ...`) parsed by an SQL language you pass in, so they get SQL highlighting, comment
tokens and completion. ABAP comment lines inside EXEC SQL stay ABAP comments.
`@codemirror/lang-sql` is not a dependency of this package.

```js
import { PLSQL, sql } from '@codemirror/lang-sql';
import { abapWithSql } from 'codemirror-lang-abap/sql';

const extensions = [abapWithSql(sql({ dialect: PLSQL }))]; // instead of abap()
```

It takes a `LanguageSupport` (its extensions, such as SQL completion, are added) or a bare
`Language`. The language it returns is a configured copy of `abapLanguage`, so it parses about a
third slower than `abapLanguage` itself (see [Limitations](#limitations)).

### Pretty printer

`prettyPrint({ keywordCase })` is a command that formats the whole document as SAP's pretty
printer does: keywords in upper case (`keywordCase: 'lower'` for lower case) and every line
reindented. It changes only the case of keyword tokens and the indentation at line starts: names,
literals, string templates, comments, pragmas and native SQL keep their text. Bind it in a keymap:

```js
import { keymap } from '@codemirror/view';
import { abap, prettyPrint } from 'codemirror-lang-abap';

const extensions = [abap(), keymap.of([{ key: 'Shift-F1', run: prettyPrint() }])];
```

A word counts as a keyword where the parser reads it as one (see `lezer-abap`'s token rules), so a
name the parser takes for a keyword changes case too; ABAP ignores the case of both. It does not
break or join lines.

### Outline

`abapOutline(state)` lists the document's classes (definition and implementation, each with its
methods as `children`), interfaces, forms, function modules, dialog modules and report events, in
document order, for an outline panel or breadcrumbs. Each entry has `kind` (`class`,
`interface`, `method`, `form`, `function`, `module` or `event`), `name` as written (`lcl_app`,
`zif_a~run`, `START-OF-SELECTION`) and the block's range `from` / `to`.

```js
import { abapOutline } from 'codemirror-lang-abap';

const here = view.state.selection.main.head;
const path = [];
for (let level = abapOutline(view.state); level.length;) {
  const entry = level.find((e) => e.from <= here && here <= e.to);
  if (!entry) break;
  path.push(entry.name);
  level = entry.children;
}
// path: ['lcl_app', 'run']
```

### Occurrence highlighting

`abapOccurrences()` highlights the occurrences of the name at the cursor, scope-aware: a name
declared in a method, form, function module or dialog module is highlighted in that procedure
only; any other name in the whole document, except in procedures that declare their own name of
the same spelling. Case does not matter (`lv_x` and `LV_X` are one name), and keywords, literals,
templates and comments never match. The marks have the class `cm-abap-occurrence`, with a light
and a dark default background you can override in your theme.

```js
import { abap, abapOccurrences } from 'codemirror-lang-abap';

const extensions = [abap(), abapOccurrences()];
```

A procedure declares a name with `name TYPE` / `name LIKE` (DATA, TYPES, FIELD-SYMBOLS,
parameters), an inline declaration (`DATA(name)`, `FIELD-SYMBOL(<name>)`) or as a FORM
parameter with a type. Method parameters are declared in the class definition, so they count as
global names. Components (`ls_row-name`, `lo_obj->name`) match by name like any other word.

### Declaration on hover

`abapHover()` shows, when the pointer rests on a name the document declares, the line that
declares it: `DATA lv_total TYPE p DECIMALS 2.` over a use of `lv_total`,
`METHODS run IMPORTING iv_n TYPE i.` over a call of `run`, the `FORM` line over a `PERFORM`, the
`CLASS ... DEFINITION` line over a class name. It finds declarations by the scope rules of
`abapOccurrences()` and shows nothing on the declaration itself or on names declared elsewhere
(DDIC types, global classes). The tooltip has the class `cm-abap-hover`.

```js
import { abap, abapHover } from 'codemirror-lang-abap';

const extensions = [abap(), abapHover()];
```

## Features

- Highlighting: the tags `lezer-abap` assigns; see its
  [highlighting table](../lezer-abap/README.md#highlighting).
- Folding: a block folds from the end of its first line (also for multi-line headers) to its
  closing keyword. Branches (ELSE, WHEN, CATCH), class sections and report events fold to their
  last statement.
- Indentation in the SAP pretty printer layout (TRY bodies two levels in, CATCH and CLEANUP one),
  with open brackets aligned. A line after a branch (WHEN, ELSE, CATCH), class section or report event stays in
  its body.
- Reindentation while you type a closing, branch, section or event keyword alone on its line
  (ENDIF, ELSE, WHEN, PUBLIC SECTION, START-OF-SELECTION), or `)` / `]`.
- Keyword-pair matching for `bracketMatching()`: IF/ENDIF, METHOD/ENDMETHOD and the other blocks.
- `"` as the line comment token. Auto-closed `(`, `[`, `{`, `'`, backquote and `|`.
- `/`, `%` and `$` as word characters, so `/scwm/cl_x` and `%key` are one word.

Completion offers:

- keywords in upper case, and built-in types, functions and constants in lower case;
- snippets for IF, CASE, LOOP, DO, WHILE, TRY, METHOD, CLASS and SELECT;
- names the document declares (`name TYPE ...`, `name LIKE ...`, `DATA(name)`, field symbols):
  the global ones and those of the enclosing method, form, function module or module. A local name
  hides a global one of the same name.

It offers nothing in comments, literals, string templates and pragmas.

## Limitations

- Completion knows only names declared in the current document, not DDIC objects, classes or
  their members.
- Analysis is limited to what `lezer-abap` parses: block structure and token types, no syntax
  check.
- `abapLanguage.parser` is a pre-configured copy that V8 keeps in fast mode. Calling
  `.configure()` on it works but returns a slower copy.

## Development

See the [root README](../../README.md#development). `npm run build` compiles `src/` to `dist/`;
`npm test` runs the editor tests in `test/`. Changes: [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE).

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with
or endorsed by SAP SE.
