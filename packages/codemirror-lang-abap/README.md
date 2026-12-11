# codemirror-lang-abap

ABAP language support for [CodeMirror 6](https://codemirror.net/), written like
`@codemirror/lang-javascript` on top of `lezer-abap`. Private to this repository for now; planned for
npm under the unscoped community name `codemirror-lang-abap`. ESM only.

```js
import { EditorView, basicSetup } from 'codemirror';
import { abap } from 'codemirror-lang-abap';

new EditorView({
  doc: 'METHOD run.\nENDMETHOD.',
  extensions: [basicSetup, abap()],
  parent: document.body,
});
```

- `abapLanguage`: an `LRLanguage` with highlighting, folding (a block folds from the end of its first
  line, also for multi-line headers, to its closing keyword; branches such as ELSE / WHEN / CATCH,
  class sections and report events fold to their last statement), indentation (SAP pretty printer layout, open brackets
  aligned), keyword-pair matching for `bracketMatching()` (IF/ENDIF, METHOD/ENDMETHOD, ...), `"` line
  comments, auto-closed `(`, `[`, `{`, `'`, backquote and `|`, `/`, `%` and `$` as word characters
  (`/scwm/cl_x`, `%key`), and reindentation as you type a closing, branch, section or event
  keyword (ENDIF, ELSE, WHEN, PUBLIC SECTION, START-OF-SELECTION) or `)` / `]` on its own line.
- `abap()`: the `LanguageSupport` to add to an editor, including autocompletion. Add
  `foldGutter()` for fold markers and `autocompletion()` (in `basicSetup`) for the completion UI.
- `abapCompletion`: the completion source `abap()` registers. It offers keywords (upper case),
  built-in types, functions and constants, snippets for common blocks (`abapSnippets`: IF, CASE,
  LOOP, DO, WHILE, TRY, METHOD, CLASS, SELECT), and the names the document declares
  (`name TYPE ...`, `DATA(name)`, field symbols): the global ones and those of the enclosing
  method, form, function module or module. It stays quiet in comments, literals, templates and
  pragmas.

`abapLanguage.parser` is a copy of the configured `lezer-abap` parser that V8 keeps in fast mode;
calling `.configure()` on it again works but parses about a third slower.

Requires Node.js 24 or later for development; the package is written in TypeScript and
`npm run build` compiles it to `dist/`. `npm test` runs the editor tests in `test/`: folding,
indentation and matching in a real `EditorState`, plus fast-check property tests on random input.

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with
or endorsed by SAP SE.
