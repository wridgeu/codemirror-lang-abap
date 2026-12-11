# ABAP for CodeMirror 6

Monorepo for two packages, versioned and tested together:

| Package | What it is |
|---|---|
| [`lezer-abap`](packages/lezer-abap) | ABAP grammar for the [Lezer](https://lezer.codemirror.net/) incremental parser. Usable without CodeMirror. |
| [`codemirror-lang-abap`](packages/codemirror-lang-abap) | CodeMirror 6 language support: highlighting, folding, indentation and keyword-pair matching on top of `lezer-abap`. |

Both are private until their first npm release. CodeMirror and Lezer upstream development lives at
[code.haverbeke.berlin](https://code.haverbeke.berlin) (the GitHub repos are archived).

```sh
npm install      # also builds the parser (prepare)
npm test         # builds, then runs both packages' tests
npm run verify   # tests, declaration check, npm pack dry run
```

## Using it from a local checkout

Until the packages are published, an app can depend on the folder:

```sh
npm install ../codemirror-lang-abap/packages/codemirror-lang-abap
```

npm links the folder, so the app resolves `@codemirror/*` and `@lezer/*` from two `node_modules`
trees. Make the bundler use one copy, for example in Vite:
`resolve: { dedupe: ['@codemirror/state', '@codemirror/view', '@codemirror/language', '@lezer/common', '@lezer/lr', '@lezer/highlight'] }`.

ABAP and SAP are trademarks of SAP SE. This project is not affiliated with SAP.
