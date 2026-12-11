<div align="center">

<h1>codemirror-lang-abap</h1>

<p>ABAP language support for CodeMirror 6.</p>

[![npm](https://img.shields.io/npm/v/codemirror-lang-abap)](https://www.npmjs.com/package/codemirror-lang-abap)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![ESM only](https://img.shields.io/badge/module-ESM%20only-F7DF1E)](#install)

</div>

Highlighting, folding, indentation, keyword-pair matching and completion for ABAP in
[CodeMirror 6](https://codemirror.net/), built on the [`lezer-abap`](../lezer-abap) grammar and
structured like `@codemirror/lang-javascript`. Part of the
[ABAP for CodeMirror 6](../../README.md) monorepo.

## Install

```sh
npm install codemirror-lang-abap
```

ES modules only, with TypeScript declarations. Not on npm yet (0.1.0 is unreleased).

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

Completion writes keywords (and the keywords of snippets) in the case you type: `if` offers
`loop`, `IF` or an explicit completion with nothing typed offers `LOOP`. To always use one case,
for a team that writes lower-case keywords, pass `keywordCase`:

```js
abap({ keywordCase: 'lower' }); // 'upper' | 'lower' | 'auto' (the default)
```

`basicSetup` already includes the fold gutter, bracket matching and the completion UI. With a
smaller setup, add `foldGutter()`, `bracketMatching()` and `autocompletion()` yourself.

## API

| Export               | Type                                      | What it is                                                   |
| -------------------- | ----------------------------------------- | ------------------------------------------------------------ |
| `abap(config?)`      | `LanguageSupport`                         | `abapLanguage` plus `abapCompletion`. Add this to an editor. |
| `abapLanguage`       | `LRLanguage`                              | The language without completion.                             |
| `abapCompletion`     | `CompletionSource`                        | The completion source `abap()` registers.                    |
| `abapSnippets`       | `readonly Completion[]`                   | The block snippets `abapCompletion` offers.                  |
| `abapCompletionPath` | `(context) => AbapCompletionPath \| null` | The selector chain before the cursor, for your own sources.  |

To use your own completion source, register it next to the language:

```js
import { completeFromList } from '@codemirror/autocomplete';
import { abapLanguage, abapSnippets } from 'codemirror-lang-abap';

const extensions = [
  abapLanguage,
  abapLanguage.data.of({ autocomplete: completeFromList(abapSnippets) }),
];
```

To complete members the document does not declare (a backend's classes, the dictionary), add a
source that reads the selector chain before the cursor with `abapCompletionPath`, as
`completionPath` of `@codemirror/lang-javascript` does. For `lo_obj->attr-co` it gives
`{ path: ['lo_obj', '->', 'attr', '-'], name: 'co' }`: names and the selectors after them, then
the name typed so far. A plain name has an empty path; a selector after a call or table expression
(`get( )->`) gives null.

```js
import { abap, abapCompletionPath, abapLanguage } from 'codemirror-lang-abap';

const backendMembers = async (context) => {
  const found = abapCompletionPath(context);
  if (!found?.path.length) return null;
  const options = await fetchMembers(found.path); // your backend
  return { from: context.pos - found.name.length, options };
};
const extensions = [abap(), abapLanguage.data.of({ autocomplete: backendMembers })];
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

- keywords in the case typed (or `keywordCase`), and built-in types, functions and constants in
  lower case;
- at the start of a statement the keywords that start one first (`LOOP`, `DATA`, `CLASS-DATA`);
  inside common statements their additions first (`INTO`, `ASSIGNING`, `WHERE` in a LOOP, `TYPE`
  in DATA, `IMPORTING` in METHODS);
- snippets in the SAP pretty printer layout: the blocks (IF, CASE, LOOP, DO, WHILE, TRY, METHOD,
  CLASS definition, implementation or both, FORM), METHODS with IMPORTING and RETURNING, DATA
  (also inline), TYPES BEGIN OF ... END OF, SELECT and READ TABLE into an inline declaration, a
  CALL FUNCTION skeleton and the constructors VALUE, COND and SWITCH. Tab moves through the
  fields in typing order; a name that repeats (the class name of a definition and implementation)
  is typed once;
- names the document declares, typed by their declaration: classes and interfaces, methods
  (`METHODS`, `CLASS-METHODS`), forms, function modules and modules (`function`), `TYPES` (`type`),
  `CONSTANTS` (`constant`), and as variables data (`DATA`, `DATA x(10)`, `DATA: BEGIN OF s`,
  `DATA(name)`), parameters, select-options, ranges, field symbols, events and aliases. Offered are
  the global ones and those of the enclosing method, form, function module or module. In a method,
  also its parameters (from the METHODS declaration) and the members of its class and of the
  superclasses the document defines. Attributes, parameters and types of a class stay in its
  definition and methods; its method names are global. A nearer name hides a farther one;
- after `me->`, `super->`, `lcl=>`, `lif~` or `ref->` (`ref` declared `TYPE REF TO lcl`,
  `NEW lcl( )` or `CAST lcl( )`): the members of a class or interface the document defines, with
  those of its superclasses and, as `lif~name`, of the interfaces it implements; only static ones
  after `=>`. After `ls-` (`ls` typed by `TYPES` / `DATA BEGIN OF`, a table type's line, `LIKE LINE
  OF`, `LOOP AT tab INTO DATA(ls)`): the components, also nested (`ls-sub-`). Otherwise nothing
  after a selector.

It offers nothing in comments, literals, string templates and pragmas, or while the name of an
inline declaration is typed (`DATA(na`).

## Limitations

- Completion knows only names declared in the current document, not DDIC objects or global
  classes and their members (see `abapCompletionPath` to add them).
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
