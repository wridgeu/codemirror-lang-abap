# Changelog

Notable changes to this package. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

### Added

- `abapLanguage` and `abap()` on `lezer-abap`: folding of blocks (from the first line of a
  multi-line header), branches, class sections and event blocks; indentation in the SAP pretty
  printer layout (TRY bodies two levels in, section bodies one level below the section) with bracket
  alignment; keyword-pair matching; `"` line comments; auto-closed brackets, quotes and backquotes,
  `|` auto-closed for string templates; slash, percent and dollar signs as word characters;
  reindentation on input only while a line holds just a closing, branch, section or event keyword
  (or `)` / `]`). ESM only.
- Block, branch and closing keyword names are derived from the parser's node set.
- A line after the last statement of a WHEN / ELSE / CATCH branch, class section or report event
  indents into it (Enter keeps the body's level). Requires Node.js 24 for development; fast-check
  property tests and Stryker mutation testing.
- Autocompletion: `abapCompletion` (keywords, types, functions, constants, declared names) and
  `abapSnippets`, registered by `abap()`. Names declared in another method, form, function module
  or module are not offered; nothing is completed in comments, literals, templates or pragmas.
- Written in TypeScript; ships compiled ES modules with declarations and source maps in `dist/`.
- Completion offers names declared with TYPE / LIKE (method parameters, chained DATA), prefers a
  procedure's local over a global of the same name, and offers `CONTEXT_KEYWORDS`. `AT PF10` to
  `AT PF24` reindent like the other report events.
