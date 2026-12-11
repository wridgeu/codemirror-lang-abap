# Changelog

## 0.1.0 (unreleased)

- `abapLanguage` and `abap()` on `lezer-abap`: folding of blocks (from the first line of a
  multi-line header), branches, class sections and event blocks; indentation in the SAP pretty
  printer layout (TRY bodies two levels in, section bodies one level below the section) with bracket
  alignment; keyword-pair matching; `"` line comments; auto-closed brackets, quotes and backquotes;
  slash and percent sign as word characters. ESM only.
- Block, branch and closing keyword names are derived from the parser's node set.
