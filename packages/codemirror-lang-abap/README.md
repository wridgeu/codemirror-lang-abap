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

`basicSetup` already includes the fold gutter, bracket matching and the completion UI. With a
smaller setup, add `foldGutter()`, `bracketMatching()` and `autocompletion()` yourself.

## API

| Export           | Type                    | What it is                                                   |
| ---------------- | ----------------------- | ------------------------------------------------------------ |
| `abap(config?)`  | `LanguageSupport`       | `abapLanguage` plus `abapCompletion`. Add this to an editor. |
| `abapLanguage`   | `LRLanguage`            | The language without completion.                             |
| `abapCompletion` | `CompletionSource`      | The completion source `abap()` registers.                    |
| `abapSnippets`   | `readonly Completion[]` | The block snippets `abapCompletion` offers.                  |

`abap()` takes an optional `AbapConfig`:

| Option        | Default | What it does                                                                                         |
| ------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `closeBlocks` | `true`  | Enter at the end of a block's opening statement that nothing closes yet adds its closer (see below). |

To use your own completion source, register it next to the language:

```js
import { completeFromList } from '@codemirror/autocomplete';
import { abapLanguage, abapSnippets } from 'codemirror-lang-abap';

const extensions = [
  abapLanguage,
  abapLanguage.data.of({ autocomplete: completeFromList(abapSnippets) }),
];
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
- Continuation lines as the pretty printer lays them out: reindenting keeps a continuation line's
  offset to its statement's first line and moves it with that line. A new continuation line goes
  under the first item after a chain colon (`DATA: a TYPE i,`), one level deeper below IMPORTING,
  RAISING and the other parameter keywords, and otherwise under the line above it.
- Macro bodies (DEFINE) indented one level, with IF, LOOP, CASE, TRY and the other control blocks
  nested by the first word of each line.
- Reindentation while you type a closing, branch, section or event keyword alone on its line
  (ENDIF, ELSE, WHEN, PUBLIC SECTION, START-OF-SELECTION), or `)` / `]`.
- Closing statements on Enter: Enter at the end of `IF x.` (or `LOOP`, `METHOD`, `CLASS`, `TRY` and
  the other blocks) opens an indented line and adds `ENDIF.` below it, at the opener's indentation
  and in its case (`if x.` gets `endif.`). Only when the parse shows the block unclosed and no stray
  closer of its kind follows; otherwise Enter works as usual. Turn it off with
  `abap({ closeBlocks: false })`.
- Keyword-pair matching for `bracketMatching()`: IF/ENDIF, METHOD/ENDMETHOD and the other blocks.
- Comment toggling (Mod-/) as ADT's Ctrl+7: a `*` in column 1 of each selected line, taken away
  again when every line has one. Lines that are all `"` comments are uncommented by CodeMirror's
  `toggleComment`, as `"` is the line comment token.
- Auto-closed `(`, `[`, `{`, `'`, backquote and `|`.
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
