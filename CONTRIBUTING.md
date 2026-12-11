# Contributing

This repository holds two npm packages:

- `packages/lezer-abap`: the Lezer grammar and tokenizer.
- `packages/codemirror-lang-abap`: the CodeMirror 6 language support built on it.

## Setup

You need Node.js 24 or later. The repository uses npm workspaces, so install once at the root:

```sh
npm ci
```

Installing also enables the git hooks (see [Commits](#commits)).

## Before you open a pull request

```sh
npm run verify
```

This is the gate CI runs on every pull request. It lints, checks formatting, runs the tests and
the word list check, type-checks, builds both packages and dry-runs `npm pack`. Each step also has
its own script in the root `package.json` if you want to run only one. `npm run format` fixes
formatting.

## Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), for example
`fix(lezer-abap): read ENDLOOP after a pragma`. commitlint checks them in a `commit-msg` hook.

The hooks live in `.githooks`. The `prepare` script that `npm install` and `npm ci` run sets
`core.hooksPath` to that folder. If you cloned without installing, run `npm install` once.

## Adding a keyword

Word lists live in `packages/lezer-abap/src/words.ts`:

- `KEYWORDS`: words the tokenizer always reads as keywords.
- `CONTEXT_KEYWORDS`: keywords of rare statements that are also common names (`flag`, `val`).
  The tokenizer reads them as names; completion still offers them.

Put a word in `CONTEXT_KEYWORDS` if real code uses it as a variable name. Then run:

```sh
npm run test:words
```

It compares the lists with the keywords, functions and types `@abaplint/core` knows, and fails if
abaplint has a word the lists lack. A monthly workflow runs it against the latest abaplint.

## Grammar tests

Parse tests are the `packages/lezer-abap/test/*.txt` files. Each case is a `#` heading, the ABAP
source, `==>`, and the expected tree:

```
# Inline declarations

DATA(a) = 1.

==>

Program(Statement(InlineDeclaration(DeclarationKeyword,"(",VariableDefinition,")"),Operator,Number,"."))
```

`npm test` regenerates the parser from `src/abap.grammar` and runs these together with the
TypeScript tests in `packages/*/test`. Add a case for every grammar or tokenizer change, including
a broken-input case in `recovery.txt` where it matters.

## Mutation testing

```sh
npm run test:mutation
```

Stryker mutates the tokenizer and the CodeMirror sources and reruns the tests. It is slow, so it
is not part of `verify`. Run it when you change `tokens.ts`, `statement.ts` or the completion
code, and check the report in `reports/mutation/index.html` for surviving mutants in your change.

## Changelog

Each package has a `CHANGELOG.md` in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format. Add a line under the unreleased version of each package your change affects, written for
users of the package.
