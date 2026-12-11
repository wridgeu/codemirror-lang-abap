# ABAP for CodeMirror 6

ABAP language support for [CodeMirror 6](https://codemirror.net/), in two packages that are
versioned and tested together:

| Package                                                 | What it is                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [`lezer-abap`](packages/lezer-abap)                     | ABAP grammar for the [Lezer](https://lezer.codemirror.net/) incremental parser. Works without CodeMirror.          |
| [`codemirror-lang-abap`](packages/codemirror-lang-abap) | CodeMirror 6 language support built on `lezer-abap`: highlighting, folding, indentation and keyword-pair matching. |

```js
import { EditorView, basicSetup } from 'codemirror';
import { abap } from 'codemirror-lang-abap';

new EditorView({
  doc: 'IF a = 1.\n  b = 2.\nENDIF.',
  extensions: [basicSetup, abap()],
  parent: document.body,
});
```

Both packages are ESM only and still private: neither is on npm yet.

## Scope

The grammar recognises ABAP's block structure (classes, methods, control blocks, SELECT loops, report
events, macros, native SQL, and so on) and splits each statement into typed tokens. It does not
check full ABAP syntax. That job belongs to a complete parser such as
[abaplint](https://abaplint.org). An editor needs something else: a tree that stays useful while
you type half-finished code and that updates in microseconds on every keystroke. The package READMEs
cover the tree and the rules.

## Development

Requires Node.js 24 or later. Both packages are written in TypeScript (7), as erasable syntax
only: Node runs the sources directly, so tests need no build step.

```sh
npm install            # installs and generates the parser (prepare)
npm test               # runs both packages' tests on the TypeScript sources
npm run typecheck      # strict type check of sources and tests (tsc)
npm run build          # compiles each package to dist/ (JavaScript, declarations, source maps)
npm run lint           # oxlint (.oxlintrc.json)
npm run format         # oxfmt (.oxfmtrc.json); format:check only checks
npm run verify         # lint, format check, tests, type check, build, pack dry run
npm run test:mutation  # Stryker mutation testing; report in reports/mutation/index.html
```

Published packages contain `dist/` (what `exports` points consumers to) and `src/` (for the
source maps); `prepack` builds them. Inside the repository, the export condition `abap-source`
resolves the packages to their TypeScript sources instead: the tests run with
`node --conditions=abap-source` and `tsconfig.json` sets it as a custom condition, so nothing
needs building first.

TypeScript is installed as the pair the TypeScript 7 release recommends: `@typescript/native`
is TypeScript 7 (the `tsc` that type-checks and builds), and `typescript` is an alias of
`@typescript/typescript6`, the 6.0 JavaScript API for tools that import `typescript` (Stryker
reads `tsconfig.json` through it). TypeScript 7 has no stable programmatic API yet.

Lint runs the correctness, suspicious and perf categories as errors, plus a set of modern-syntax
and ESM rules, and a complexity budget: cyclomatic complexity 10 per function, nesting depth 3,
4 parameters, 3 nested callbacks (4 in tests). Warnings fail the run, as do unused disable
comments.

The tests cover:

- **Corpus tests** (`packages/lezer-abap/test/*.txt`): Lezer `fileTests` with an expected tree for
  each ABAP snippet.
- **Property tests** (`*/test/properties.test.ts`, [fast-check](https://fast-check.dev)), checking
  that:
  - any input parses into a tree that covers it exactly;
  - an incremental reparse after random edits equals a fresh parse;
  - letter case never changes the tree;
  - pathological input parses in bounded time;
  - folding, indentation and keyword matching stay inside the document.
- **Incremental stress tests** (`packages/lezer-abap/test/incremental-stress.test.ts`): chained
  random edits (periods, quotes, comments, block and SQL CASE words, brackets) on documents where
  tokens depend on text far away, with the default and a 128-node buffer; every reparse must
  equal a fresh parse.
- **Editor tests** (`packages/codemirror-lang-abap/test`): folding, indentation, matching and
  completion in a real `EditorState`.
- **Language sync** (`npm run check:words`, part of `verify`): the word lists against
  [abaplint](https://abaplint.org)'s statements, built-ins and SQL functions (dev dependency
  only). A monthly workflow also runs it against the latest abaplint and compares the block
  structure with abaplint's parse on a large real-world ABAP source (`npm run compare:parse`).
- **Mutation tests** ([Stryker](https://stryker-mutator.io)) on the tokenizer and the editor
  glue code, to find logic that no test checks.

## Using a local checkout

Until the packages are published, an app can depend on the folder:

```sh
npm install ../codemirror-lang-abap/packages/codemirror-lang-abap
```

npm links the folder, so the app resolves `@codemirror/*` and `@lezer/*` from two `node_modules`
trees. Make the bundler use one copy. In Vite, for example:
`resolve: { dedupe: ['@codemirror/state', '@codemirror/view', '@codemirror/language', '@lezer/common', '@lezer/lr', '@lezer/highlight'] }`.

## License

MIT © wridgeu. The keyword lists derive from the Monaco Editor's ABAP grammar (MIT, Microsoft); see
[NOTICE](packages/lezer-abap/NOTICE).

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with
or endorsed by SAP SE.
