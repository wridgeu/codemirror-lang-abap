<div align="center">

<h1>ABAP for CodeMirror 6</h1>

<p>A Lezer grammar and CodeMirror 6 language extension for ABAP.</p>

[![CI](https://github.com/wridgeu/codemirror-lang-abap/actions/workflows/ci.yml/badge.svg)](https://github.com/wridgeu/codemirror-lang-abap/actions/workflows/ci.yml)
[![lezer-abap on npm](https://img.shields.io/npm/v/lezer-abap?label=lezer-abap)](https://www.npmjs.com/package/lezer-abap)
[![lezer-abap on npmx](https://npmx.dev/api/registry/badge/version/lezer-abap?label=lezer-abap%20%28npmx%29)](https://npmx.dev/package/lezer-abap)
[![codemirror-lang-abap on npm](https://img.shields.io/npm/v/codemirror-lang-abap?label=codemirror-lang-abap)](https://www.npmjs.com/package/codemirror-lang-abap)
[![codemirror-lang-abap on npmx](https://npmx.dev/api/registry/badge/version/codemirror-lang-abap?label=codemirror-lang-abap%20%28npmx%29)](https://npmx.dev/package/codemirror-lang-abap)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node.js >= 24.11.0](https://img.shields.io/badge/node-%3E%3D24.11.0-339933?logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-types%20included-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![ESM](https://img.shields.io/badge/module-ESM-F7DF1E)](#packages)

</div>

This monorepo contains a [Lezer](https://lezer.codemirror.net/) grammar for ABAP and a [CodeMirror 6](https://codemirror.net/) language package built on top of it.

The grammar parses ABAP block structure (classes, interfaces, methods, reports, events, forms, function/dynpro modules, macros, `SELECT`/`WITH` loops, `EXEC SQL`, and AMDP SQLScript bodies) and tokenizes statements incrementally. It does not perform full syntax validation; pair it with [abaplint](https://abaplint.org) via `codemirror-lang-abap/lint` if you need diagnostics.

> [!NOTE]
> This repository was primarily written with LLMs ("vibe coded") using speech-to-text during post-surgery recovery.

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

## Packages

Both packages ship ESM with TypeScript declarations and are versioned independently.

| Package                                                 | What it provides                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`lezer-abap`](packages/lezer-abap)                     | Standalone Lezer parser, `@lezer/highlight` tags, and ABAP word lists.                                                                                                                                                                                                                                                                                                                          |
| [`codemirror-lang-abap`](packages/codemirror-lang-abap) | CodeMirror 6 support: highlighting, folding, indentation, block-keyword matching, auto-closing blocks on Enter, completion (keywords, snippets, class members, structure components), hover, occurrences, outline, and pretty printing. Optional subpaths add lazy language description (`/description`), `abaplint` linting (`/lint`, `/lint-worker`), and embedded SQL highlighting (`/sql`). |

`codemirror-lang-abap` takes `@codemirror/state`, `@codemirror/view`, `@codemirror/language`, and `@codemirror/autocomplete` as peer dependencies (and `@codemirror/lint` as an optional peer for `codemirror-lang-abap/lint`) so apps keep a single copy of each.

## How it works

The grammar is compiled with `@lezer/generator`, runs on `@lezer/lr`, and maps nodes to standard `@lezer/highlight` tags so any CodeMirror theme works out of the box. Because ABAP has no reserved words, a hand-written external tokenizer resolves context-sensitive keywords (e.g. `if`, `method`, `data`) and `SELECT`/`WITH` loop headers.

Block structure is checked against `abaplint` across 1,619 real-world ABAP files (including abapGit, open-abap, and abap2xlsx), and incremental reparses are tested to match fresh parses.

### Other CodeMirror ABAP packages

- [`@exercism/codemirror-lang-abap`](https://www.npmjs.com/package/@exercism/codemirror-lang-abap): Lezer-based CodeMirror 6 package built for Exercism's ABAP Objects track (bundled grammar, OO subset).
- [`codemirror-abap`](https://www.npmjs.com/package/codemirror-abap): CodeMirror 5 mode.
- [`codemirror6-abap`](https://www.npmjs.com/package/codemirror6-abap): CodeMirror 6 stream parser without a syntax tree.

## Development

Requires Node.js `>=24.11.0`. Sources use erasable TypeScript syntax so Node runs them directly without a build step.

```sh
npm install
npm run verify
```

`npm install` applies the local `@lezer/lr` dev patches, generates the parser, and configures git hooks in `.githooks/` (outside CI, unless a custom `core.hooksPath` is already set).

### Scripts

| Command                             | Description                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run verify`                    | Runs the CI gate: format check, build, lint, typecheck, tests, word-list sync, and `publint`/`attw`.                                                                           |
| `npm run build`                     | Generates the Lezer parser and compiles both packages to `dist/`.                                                                                                              |
| `npm test`                          | Runs corpus, property (`fast-check`), incremental-stress, reuse, and editor tests.                                                                                             |
| `npm run test:words`                | Checks word lists, block rules, and keyword followers against `@abaplint/core`.                                                                                                |
| `npm run format` / `format:check`   | Formats or checks formatting with `oxfmt`.                                                                                                                                     |
| `npm run lint` / `lint:fix`         | Lints with `oxlint`.                                                                                                                                                           |
| `npm run typecheck`                 | Type-checks with TypeScript 7 (`@typescript/native`).                                                                                                                          |
| `npm run pack:check`                | Checks packed tarballs and ESM exports with `publint --strict` and `attw`.                                                                                                     |
| `npm run check:consumers`           | Packs both packages and tests them in isolated consumer apps (lowest peers + mixed `@codemirror/state` detection) under TS 6 and TS 7 (`node16` and `bundler`). Needs network. |
| `npm run compare:parse -- <paths>`  | Compares block structure of `.abap` files against `abaplint`.                                                                                                                  |
| `npm run compare:tokens -- <paths>` | Compares keyword/name classification word-by-word against `abaplint` (supports `--max <n>`).                                                                                   |
| `npm run test:mutation`             | Runs Stryker mutation tests (HTML report in `reports/mutation/index.html`).                                                                                                    |
| `npm run demo`                      | Bundles and serves the local CodeMirror 6 interactive playground on `http://127.0.0.1:4173`.                                                                                   |
| `npm run test:e2e`                  | Runs the Playwright Chromium E2E test suite against the `demo/` playground.                                                                                                    |

### Notes

- **Workspace resolution:** Inside the repo, `node --conditions=abap-source` and `tsconfig.json` resolve packages directly to `src/*.ts`. Published packages ship `dist/` plus `src/` for source maps.
- **`@lezer/lr` patches:** [`patches/`](patches) fixes three upstream `@lezer/lr` bugs for local dev. Published packages do not depend on them, and CI runs the test suite against unpatched `@lezer/lr`.
- **TypeScript 6 & 7:** TypeScript 7 (`@typescript/native`) handles `typecheck` and `build`. `typescript` aliases `@typescript/typescript6` for tools that need the programmatic TS API (such as Stryker).
- **Monthly sync:** A scheduled GitHub Actions workflow checks word lists against `@abaplint/core@latest` and runs `compare:parse` on pinned abapGit (~165k lines) and `SAP-samples/abap-cheat-sheets` (ABAP Cloud / RAP / SQL) corpora.

## Using a local checkout

Build both packages first (and rebuild after source edits):

```sh
npm ci && npm run build
```

Then install the package folder in your app:

```sh
npm install ../codemirror-lang-abap/packages/codemirror-lang-abap
```

Because npm symlinks local folders, dedupe `@codemirror/*` and `@lezer/*` in your bundler so only one copy loads (for example, in `vite.config.js`):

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

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (enforced by `.githooks/`). See [CONTRIBUTING.md](CONTRIBUTING.md). Release notes are in each package's `CHANGELOG.md`.

## License

[MIT](LICENSE) © [wridgeu](https://github.com/wridgeu).

Keyword lists derive from the Monaco Editor's ABAP grammar (MIT, Microsoft); see [NOTICE](packages/lezer-abap/NOTICE).

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with or endorsed by SAP SE.
