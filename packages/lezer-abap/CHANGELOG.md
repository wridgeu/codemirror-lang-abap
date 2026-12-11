# Changelog

## 0.1.0 (unreleased)

- Contextual block tokenizer with `BlockHeader` nodes, event blocks without closers, opaque
  DEFINE / EXEC SQL bodies and the MODULE, PROVIDE, CHAIN, TEST-SEAM, TEST-INJECTION, ENHANCEMENT,
  ENHANCEMENT-SECTION, WITH, CATCH SYSTEM-EXCEPTIONS and ON CHANGE OF blocks.
- Class bodies hold methods or `SectionBlock`s; procedure bodies hold no procedures, so a missing
  ENDMETHOD or ENDFORM stays a local error.
- SELECT loop rule (SINGLE, table targets, PACKAGE SIZE, aggregates, GROUP BY, statements over the
  look-ahead bound) and AT control levels only inside LOOP. SQL CASE expressions spanning lines stay
  in their statement.
- Selector tokens (also `AssociationSelector` for CDS paths), inline declarations, host
  expressions, string templates (literal text ends at the line end), pragma parameters and split
  word categories.
- Ships its `src/` as is (ESM only); MIT, with the Monaco word lists credited in `NOTICE`.
