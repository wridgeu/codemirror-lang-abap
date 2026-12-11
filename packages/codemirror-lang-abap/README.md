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
  parent: document.body
});
```

- `abapLanguage`: an `LRLanguage` with highlighting, folding (a block folds from the end of its first
  line, also for multi-line headers, to its closing keyword; branches such as ELSE / WHEN / CATCH,
  class sections and report events fold to their last statement), indentation (SAP pretty printer layout, open brackets
  aligned), keyword-pair matching for `bracketMatching()` (IF/ENDIF, METHOD/ENDMETHOD, ...), `"` line
  comments, auto-closed `(`, `[`, `{`, `'` and backquote, and `/` and `%` as word characters
  (`/scwm/cl_x`, `%key`).
- `abap()`: the `LanguageSupport` to add to an editor. Add `foldGutter()` for fold markers.

`abapLanguage.parser` is a copy of the configured `lezer-abap` parser that V8 keeps in fast mode;
calling `.configure()` on it again works but parses about a third slower.

Test with `npm test`.

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with
or endorsed by SAP SE.
