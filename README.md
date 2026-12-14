<div align="center">

<h1>ABAP for CodeMirror 6</h1>

<p>A Lezer grammar and CodeMirror 6 language support for ABAP.</p>

[![CI](https://github.com/wridgeu/codemirror-lang-abap/actions/workflows/ci.yml/badge.svg)](https://github.com/wridgeu/codemirror-lang-abap/actions/workflows/ci.yml)
[![lezer-abap on npm](https://img.shields.io/npm/v/lezer-abap?label=lezer-abap)](https://www.npmjs.com/package/lezer-abap)
[![codemirror-lang-abap on npm](https://img.shields.io/npm/v/codemirror-lang-abap?label=codemirror-lang-abap)](https://www.npmjs.com/package/codemirror-lang-abap)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-types%20included-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![ESM](https://img.shields.io/badge/module-ESM-F7DF1E)](#packages)

</div>

This monorepo holds two packages, versioned and tested together. The grammar parses ABAP's block
structure (classes, methods, control blocks, SELECT loops, report events, macros, native SQL) and
splits each statement into typed tokens. It is built for an editor: the tree stays useful while
code is half-typed, and a keystroke reparses about one statement. It does not check full ABAP
syntax; use [abaplint](https://abaplint.org) for that.

## Packages

| Package                                                 | Contents                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`lezer-abap`](packages/lezer-abap)                     | ABAP grammar for the [Lezer](https://lezer.codemirror.net/) parser, with highlighting tags and word lists.                                                                                                                                                                         |
| [`codemirror-lang-abap`](packages/codemirror-lang-abap) | CodeMirror 6 support on top of `lezer-abap`: highlighting, folding, indentation, keyword matching, completion with class members and structure components; opt-in abaplint linting, SQL in EXEC SQL and AMDP bodies, hover, occurrence highlighting, outline and a pretty printer. |

Both ship ES modules with TypeScript declarations. `codemirror-lang-abap` takes `@codemirror/state`, `view`, `language` and
`autocomplete` as peer dependencies (plus `@codemirror/lint` as an optional peer dependency for
`codemirror-lang-abap/lint`), so an app keeps one copy of each. To try changes not yet
released, see [Using a local checkout](#using-a-local-checkout).

### Built on Lezer and CodeMirror

Nothing here replaces the standard machinery. The grammar (`abap.grammar`) is compiled by
[`@lezer/generator`](https://github.com/lezer-parser/generator) and runs on
[`@lezer/lr`](https://github.com/lezer-parser/lr); highlighting maps the tree's nodes to the
standard [`@lezer/highlight`](https://github.com/lezer-parser/highlight) tags, so any CodeMirror
theme styles it. Folding, indentation, bracket matching and completion use the
[`@codemirror/language`](https://github.com/codemirror/language) and
[`@codemirror/autocomplete`](https://github.com/codemirror/autocomplete) APIs.

The one hand-written part is an external tokenizer, Lezer's own extension point for languages a
grammar file cannot tokenize alone. ABAP needs it: it has no reserved words, so whether `if`,
`method` or `data` is a keyword or a name depends on where it stands, and whether a SELECT opens a
loop depends on the rest of the statement.

### Other ABAP packages for CodeMirror

We know of these packages and wrote this one on purpose, with a different scope:

- [`@exercism/codemirror-lang-abap`](https://www.npmjs.com/package/@exercism/codemirror-lang-abap)
  (CodeMirror 6, Lezer) is written for Exercism's ABAP track: it reads ABAP Objects code (class
  definitions and implementations and the statements in methods) and completes the members of
  classes and structures declared in the same file. Its grammar ships inside the package.
- [`codemirror-abap`](https://www.npmjs.com/package/codemirror-abap) is a CodeMirror 5 mode, and
  [`codemirror6-abap`](https://www.npmjs.com/package/codemirror6-abap) a CodeMirror 6 stream parser
  (no syntax tree).

What this repository adds:

- The grammar is a package of its own, `lezer-abap`, for use without CodeMirror (outlines,
  analysis tools, other editors on Lezer).
- It covers the whole language, not only ABAP Objects: reports and their events, FORMs, function
  modules, dynpro modules, selection screens, macros, SELECT loops, native SQL and AMDP bodies.
- Every block keyword matches its closer (IF with ENDIF, METHOD with ENDMETHOD), not only
  brackets, and Enter after an opening statement adds its closer.
- Completion follows selector chains (`me->mo_next->`, `super->`, `ls_row-sub-`, loop variables)
  and offers keywords in the case you type; `abapCompletionPath` lets a backend add its own
  members.
- Editor features the others lack: abaplint diagnostics, SQL highlighting in native SQL and AMDP
  bodies, declaration on hover, occurrence highlighting, an outline and a pretty printer. Each is
  opt-in and stays out of the default bundle.
- The block structure matches abaplint's on 1,619 real files (abapGit, open-abap, abap2xlsx, the
  ABAP cheat sheets and others) with no error nodes. At CodeMirror's default buffer size an incremental parse gives the
  tree a fresh parse gives in every tested edit chain; random edit chains, property tests and
  mutation testing check this.

## Quick start

```sh
npm install codemirror codemirror-lang-abap
```

```js
import { EditorView, basicSetup } from 'codemirror';
import { abap } from 'codemirror-lang-abap';

new EditorView({
  doc: 'IF a = 1.\n  b = 2.\nENDIF.',
  extensions: [basicSetup, abap()],
  parent: document.body,
});
```

## Development

Requires Node.js 24 or later. The sources are TypeScript with erasable syntax only, so Node runs
them directly and tests need no build step.

```sh
npm install   # also generates the parser and turns on the git hooks
npm run verify
```

`npm run verify` is the full gate that CI runs on Node 24 and 26: format check (oxfmt), build,
lint (oxlint, after the build that generates the parser), type check, tests, the abaplint word check (`npm run test:words`) and package export checks (`publint` and `attw`). Each step is its own script in the root `package.json`, next to `format`, `lint:fix`,
`compare:parse`, `compare:tokens`, `check:consumers` and `test:mutation`. `npm run compare:parse -- <files or folders>`
compares the blocks of `.abap` files with abaplint's; files abaplint cannot structure are listed,
and only their error nodes are checked. `npm run compare:tokens -- <files or folders>` compares,
word by word, whether a word is a keyword or a name, and lists the mismatches by word and
statement, most frequent first. With `--max <n>` it fails on more than `n` mismatches: pass the
last count, so the number can only go down.

`npm run check:consumers` packs both packages and installs them into a temporary app with the
lowest versions their dependency and peer ranges allow, plus TypeScript 7 (`tsc`) and TypeScript 6
(`tsc6`). It checks that the app keeps one copy of `@codemirror/state`, builds an `EditorView` (on
happy-dom), and type-checks strict ES module (`.mts`) code with both `node16` and `bundler`
resolution. A second app pins `@codemirror/state` (`6.3.0`) and `@codemirror/view` (`6.44.3`), so
npm installs a second state for view; the check must report that copy. It needs the network, so it
is not part of `verify`: run it when you change a dependency or peer range.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/). Git hooks in
`.githooks` (enabled by `npm install`) run commitlint on the message and the format and lint
checks before each commit; see [CONTRIBUTING.md](CONTRIBUTING.md).

Inside the repository the export condition `abap-source` resolves both packages to their
TypeScript sources: tests run with `node --conditions=abap-source`, and `tsconfig.json` sets it as
a custom condition. Published packages contain the compiled `dist/` (ES modules) and `src/` for
source maps.

`npm install` also applies the patches in [`patches/`](patches) (three `@lezer/lr` bugs,
documented there) to this repository's dependencies. Published packages do not depend on them:
`lezer-abap` gives the same trees with the unpatched release, which CI also tests.

TypeScript 7 (`@typescript/native`) type-checks and builds. `typescript` is an alias of
`@typescript/typescript6`, for tools that import the TypeScript API (Stryker reads
`tsconfig.json` through it); TypeScript 7 has no stable programmatic API yet.

## Testing

- Corpus tests: Lezer `fileTests` in `packages/lezer-abap/test/*.txt`, an expected tree per
  snippet.
- Property tests ([fast-check](https://fast-check.dev)): any input yields a tree that covers it
  exactly; an incremental reparse equals a fresh parse; letter case never changes the tree;
  pathological input parses in bounded time; folding, indentation and matching stay inside the
  document.
- Incremental stress tests: chained random edits on documents where tokens depend on text far
  away, fed in line chunks as CodeMirror does, with the default buffer and 128- and 8-node
  buffers. Every reparse must equal a fresh parse.
- Reuse tests: where an incremental parse stops and restarts reusing the old tree, and that no
  node holding a syntax error is reused.
- Editor tests: folding, indentation, matching and completion in a real `EditorState`.
- Mutation tests ([Stryker](https://stryker-mutator.io)) on the tokenizer, the reuse logic and the
  editor code. The HTML report goes to `reports/mutation/index.html`.
- abaplint word sync: checks the word lists against abaplint's statements, built-ins and SQL
  functions. Part of `verify`.
- Parse comparison: compares the block structure with abaplint's parse of given ABAP files.
- Token comparison: compares keywords and names word by word with abaplint's parse of given ABAP
  files.

A monthly workflow runs the word check against the latest abaplint and the parse comparison on
abapGit's standalone source (about 165,000 lines), and opens an issue on any difference.

## Using a local checkout

To try changes that are not released yet, install dependencies and build the packages in this
repository first (and rebuild after source edits):

```sh
npm ci && npm run build
```

Then an app can depend on the folder:

```sh
npm install ../codemirror-lang-abap/packages/codemirror-lang-abap
```

npm links the folder, so the app can resolve `@codemirror/*` and `@lezer/*` from two
`node_modules` trees. Make the bundler use one copy. In Vite (`vite.config.js`):

```js
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    dedupe: [
      '@codemirror/state',
      '@codemirror/view',
      '@codemirror/language',
      '@codemirror/autocomplete',
      // Add '@codemirror/lint' when using codemirror-lang-abap/lint.
      '@lezer/common',
      '@lezer/lr',
      '@lezer/highlight',
    ],
  },
});
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Changes are listed in each package's `CHANGELOG.md`.

## License and credits

[MIT](LICENSE) © [wridgeu](https://github.com/wridgeu).

The keyword lists derive from the Monaco Editor's ABAP grammar (MIT, Microsoft); see
[NOTICE](packages/lezer-abap/NOTICE).

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with
or endorsed by SAP SE.
