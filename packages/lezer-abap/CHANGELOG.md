# Changelog

Notable changes to this package. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

### Added

- Contextual block tokenizer with `BlockHeader` nodes, event blocks without closers, opaque
  DEFINE / EXEC SQL bodies and the MODULE, PROVIDE, CHAIN, TEST-SEAM, TEST-INJECTION, ENHANCEMENT,
  ENHANCEMENT-SECTION, WITH, CATCH SYSTEM-EXCEPTIONS and ON CHANGE OF blocks.
- Class bodies hold methods or `SectionBlock`s; procedure bodies hold no procedures, so a missing
  ENDMETHOD or ENDFORM stays a local error.
- SELECT loop rule (SINGLE, table targets, PACKAGE SIZE, aggregates, GROUP BY, statements over the
  look-ahead bound) and AT control levels only inside LOOP. SQL CASE expressions spanning lines stay
  in their statement, also after earlier statements and more than 4000 characters into one.
- Selector tokens (also `AssociationSelector` for CDS paths), inline declarations, host
  expressions, string templates (literal text ends at the line end), pragma parameters and split
  word categories.
- Written in TypeScript; ships compiled ES modules with declarations and source maps in `dist/`
  (ESM only); MIT, with the Monaco word lists credited in `NOTICE`.
- Requires Node.js 24 for development (no `engines` constraint for consumers); property tests (fast-check) for coverage, incremental
  reparsing, case insensitivity and bounded parse time; Stryker mutation testing.
- `lezer-abap/words` exports the word lists. Keyword-named variables in expressions and chained
  declarations are `Identifier`s.
- The tokenizer is split into the word tokenizer (`tokens.ts`), the statement scan (`statement.ts`)
  and the shared character helpers (`chars.ts`).
- Incremental parses give the same tree as a fresh parse (checked over tens of thousands of
  chained random edits, also with 128-node buffers). Reuse stops at the code before a change and
  restarts after the next statement end behind it, nodes holding syntax errors are never reused, a
  statement's first token and bracket contents have their own repeat terms, and the context
  tracker (`blockContext`) is the stack of open blocks, which also replaces the loop-only tracker.
  Depends on `@lezer/common`.
- A keyword directly before `(` with a blank inside is a method call, as ABAP reads it
  (`cleanup( lo )`, `IF exists( a )`); without the blank it keeps its keyword reading
  (`VALUE(rv)`, `exception(1)` stays a name with a length). CAST and OVER stay SQL keywords.
- Word lists checked against abaplint (`npm run test:words`, and monthly in CI together with a
  parse comparison on a large real-world ABAP corpus). New keywords, functions and `abap_on` /
  `abap_off`; keywords of rare statements that are everyday names (`flag`, `val`, `depth`) are
  in `CONTEXT_KEYWORDS`, which completion offers and the tokenizer reads as names.
