# Contributing

This repository holds two npm packages:

- `packages/lezer-abap`: the Lezer grammar and tokenizer.
- `packages/codemirror-lang-abap`: the CodeMirror 6 language support built on it.

## Setup

You need Node.js 24.11.0 or later. The repository uses npm workspaces, so install once at the root:

```sh
npm ci
```

Installing also enables the git hooks (see [Commits](#commits)).

## Before you open a pull request

```sh
npm run verify
```

This runs the main CI checks locally. It lints, checks formatting, runs the tests and
the word list check, type-checks, builds both packages and checks their exports with `publint` and
`attw`. Each step also has its own script in the root `package.json` if you want to run only one.
`npm run format` fixes formatting.

CI runs `npm run check:consumers` and `npm run test:e2e` separately. After changing the compiler,
declarations or package exports, run `npm run check:consumers` with network access. It installs
both tarballs in a temporary app and prints each compiler's version before checking the declarations
under `node16` and `bundler`. Expect one TypeScript 7.1 run and one TypeScript 6 run. Only the
temporary app needs TypeScript 6.

## Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), for example
`fix(lezer-abap): read ENDLOOP after a pragma`. commitlint checks them in a `commit-msg` hook.

The hooks live in `.githooks`. The `prepare` script that `npm install` and `npm ci` run generates
the parser and sets `core.hooksPath` to that folder (skipping CI and preserving any custom
`core.hooksPath` already configured). If you cloned without installing, run `npm install` once.

## Adding a keyword

Word lists live in `packages/lezer-abap/src/words.ts`:

- `KEYWORDS`: default keyword candidates (still read as identifiers in variable/assignment/selector
  positions).
- `CONTEXT_KEYWORDS`: keywords of rare statements that are also common names (`flag`, `val`).
  The tokenizer reads them as names; completion still offers them.

Put a word in `CONTEXT_KEYWORDS` if real code uses it as a variable name. Then run:

```sh
npm run test:words
```

It compares the lists with the keywords, functions and types `@abaplint/core` knows, and fails if
abaplint has a word the lists lack (excluding the documented allowlists and `st_*` spatial
functions), or if `src/followers.ts` is out of date (`npm run generate:followers` updates it). It
also makes random statements from abaplint's grammar and fails if the parser reads a keyword in them
as a name, with the shortest statement that shows it. A monthly workflow runs it against the latest
abaplint.

## Grammar tests

Parse tests are the `packages/lezer-abap/test/*.txt` files. Each case is a `#` heading, the ABAP
source, `==>`, and the expected tree:

```
# Inline declarations

DATA(a) = 1.

==>

Program(Statement(InlineDeclaration(DeclarationKeyword,"(",VariableDefinition,")"),Operator,Number,"."))
```

Run `npm run generate` after editing `src/abap.grammar`, then `npm test` to run these parse tests
together with the TypeScript tests in `packages/*/test`. Add a case for every grammar or tokenizer
change, including a broken-input case in `recovery.txt` where it matters.

## Editor boundary checks

Run the focused checks from the repository root with this command.

```sh
node --conditions=abap-source --test packages/codemirror-lang-abap/test/comment-roundtrip.test.ts scripts/sql-oracle.test.ts
```

For comment changes, check the first edit as well as the round trip. Each affected
line must keep its original text under the marker for its destination language.
A second press with the mapped selection must restore the exact document, including
after reopening it. The fixed matrix covers every contiguous line range in both
SQL modes. The generated cases also vary cursor positions and selection direction.
Keep any minimized counterexample as a fixed case.

For SQL chains, compare completion and declaration lookup with the separate
statements produced by abaplint. Check the inherited clause before a later keyword
can reset it. A reference parser rejecting the fixture is a test failure.

## Mutation testing

```sh
npm run test:mutation
```

Stryker mutates the tokenizer and the CodeMirror sources and reruns the tests. It is slow, so it
is not part of `verify`. Run it when you change the tokenizer (`packages/lezer-abap/src`) or the
completion code, and check the report in `reports/mutation/index.html` for surviving mutants in your
change.

The default run uses four workers and limits each TAP process to 768 MiB of V8 old space.
Some mutations cause unbounded allocations. Check timeouts and runtime errors separately
before interpreting the score. Stryker counts timeouts as detections.

Node runs the TAP tests directly, so we exclude `tsconfig.json` from the sandbox to skip
Stryker's config rewriter, which uses a compiler API missing from TypeScript 7.

## Releases

[release-please](https://github.com/googleapis/release-please) reads the Conventional Commits on
`main` and keeps one release pull request open for both packages. It bumps the versions and writes
each package's `CHANGELOG.md`: `feat` and breaking changes (`!` / `BREAKING CHANGE`) raise the minor
version, and non-breaking `fix`, `perf` and `revert` raise the patch version (while the packages are
below 1.0). Other commit types do not start a release. Merging the release
pull request tags each released package (`lezer-abap-v0.1.0`), creates the GitHub releases and
publishes to npm with provenance, `lezer-abap` first.
If a package of a release does not reach npm, run the Release workflow by hand on that package's
release tag (e.g. `lezer-abap-v0.1.0` or `codemirror-lang-abap-v0.1.0`) for each missing package:
each dispatch publishes only the package named by its tag if that version is not on npm yet.

Do not edit `CHANGELOG.md` or the package versions by hand; write a good commit message instead.

One-time setup for maintainers:

- GitHub, Settings > Actions > General: enable "Allow GitHub Actions to create and approve pull
  requests".
- npmjs.com, each package's Settings > Trusted publishing: add GitHub Actions with repository
  `wridgeu/codemirror-lang-abap` and workflow `release-please.yml`, enabling direct `npm publish`
  authorization and completing validation within npm's two-day window. npm only allows configuring
  trusted publishing once a package exists; publish `0.1.0` manually first (with
  `--provenance=false`, `lezer-abap` before `codemirror-lang-abap`).
- Release pull requests opened with `GITHUB_TOKEN` may require maintainer approval before CI runs
  on the PR; approve the pending workflow run in the Actions tab if branch protection requires CI.
