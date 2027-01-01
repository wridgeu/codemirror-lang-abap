// Compares the word lists of lezer-abap with what abaplint (@abaplint/core, a dev dependency only)
// knows: every keyword of its statement and expression matchers, its built-in and ABAP SQL
// functions, built-in and dictionary types and built-in data. A word abaplint gains that neither
// our lists nor the allowlists below hold fails the check; the scheduled workflow runs it against
// the latest abaplint. Words we have and abaplint lacks must be listed in `ONLY_LEZER` (dynpro,
// list colors, RAP behavior implementations and some legacy additions).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';

import abaplint from '@abaplint/core';
import { parser } from 'lezer-abap';
import * as words from 'lezer-abap/words';

import { STATEMENT_FIRST_WORDS } from '../packages/codemirror-lang-abap/src/statements.ts';

const require = createRequire(import.meta.url);

// abaplint words we deliberately do not list: its own spellings and internal names.
const NOT_ABAP = `
%_final %_hints %_predefined %_c_pointer %_backspace %_charsize %_cr_lf %_endian %_formfeed
%_horizontal_tab %_maxchar %_minchar %_newline %_vertical_tab
occurence occurences t000 substr_regexpr
`;

// Dictionary type codes abaplint reads from DDIC metadata (DF16_DEC as d16f, ...): they are not
// written in ABAP source. Any other word abaplint gains fails the check: add it to words.ts.
const KNOWN_GAPS = `
d16f d16s d34f d34s rstr sstr strg
`;
// ABAP SQL spatial functions (ST_AREA, ...): about 140, left out of completion on purpose.
const SPATIAL = /^st_/u;

// Versions abaplint parses: a new one is a release whose keyword documentation to review.
const KNOWN_VERSIONS = `
open-abap v700 v702 v740sp02 v740sp05 v740sp08 v750 v751 v752 v753 v754 v755 v756 v757 v758 v816
Cloud
`;

// The words lezer-abap lists that abaplint's keywords, built-ins and types lack, kept by hand: a
// new word abaplint does not know must be added here, and one abaplint has learned must be removed.
const ONLY_LEZER = `
abap_bool abbreviated adjust_numbers appendage applicationuser aspect b backup black blue bt
catch-system-exceptions cds_client check_before_save ci_ class-coding class-pool coding connect
customer cycles decimal_shift defining disconnect divide-corresponding dynamic end-lines
end-of-editing end-of-file expand extend finalize fkeq fkge fltp_to_dec functionality gaps gkeq gkge
grant green head-lines implementations indicator inout interface-pool llang locale_sap mail
major-id me minimum minor-id multiply-corresponding nb node nodetype ole orphans pattern person
pfcg_mapping pink projection red reduced remote responsible returns rmc_communication_failure
rmc_invalid_status rmc_system_failure role s schema start-of-editing strict summing super
switchstates syncpoints syntax-trace system-exit table_line title-lines trace-entry verbatim view
yellow
`;

const split = (list: string) => list.trim().split(/\s+/u);
const allowed = new Set([...split(NOT_ABAP), ...split(KNOWN_GAPS)]);

/** Every word our grammar knows, block keywords (the parser's all-caps terms) included. */
function ourWords() {
  const blocks = parser.nodeSet.types
    .map((type) => type.name)
    .filter((name) => /^[A-Z_]+$/u.test(name))
    .map((name) => name.toLowerCase().replaceAll('_', '-'));
  return new Set([...Object.values(words).flat(), ...blocks]);
}

/** Keywords of all abaplint statements and expressions, split into single words. */
function abaplintKeywords() {
  const statements = abaplint.ArtifactsABAP.getStatements().map((s) => s.getMatcher());
  const expressions = abaplint.ArtifactsABAP.getExpressions().map((e) => new e().getRunnable());
  // Phrases such as `NO STANDARD PAGE HEADING`; punctuation terminals (`AT /`) are dropped.
  const phrases = [...statements, ...expressions].flatMap((runnable) => runnable.listKeywords());
  return new Set(
    phrases.flatMap((phrase) => phrase.split(/\s+/u)).filter((w) => /^[a-z%][\w%-]*$/iu.test(w)),
  );
}

// shortcut: deep requires into abaplint's build, which its public API does not expose; if a
// release moves them, this check fails at the require and needs the new paths.
/** Built-in functions and ABAP SQL functions. */
function abaplintFunctions() {
  const sql = require('@abaplint/core/build/src/abap/2_statements/expressions/sql_function.js');
  const defs: (readonly [string, ...unknown[]])[] = [
    ...sql.sqlFunctionDefs,
    ...sql.sqlNamedFunctionDefs,
    ...sql.sqlSpatialFunctionDefs,
    ...sql.sqlSpatialAggregateDefs,
  ];
  return new Set([...Object.keys(abaplint.BuiltIn.methods), ...defs.map(([name]) => name)]);
}

/** Built-in ABAP types and dictionary types: the `case` labels of abaplint's type lookups. */
function abaplintTypes() {
  const { DDIC } = require('@abaplint/core/build/src/ddic.js');
  const source = `${DDIC.prototype.lookupBuiltinType}${DDIC.prototype.textToType}`;
  return new Set([...source.matchAll(/case "([^"]+)"/gu)].map((m) => m[1] ?? ''));
}

/** Built-in data objects (sy, screen, abap_true, ...), without component paths (sy-repid). */
function abaplintData() {
  const builtin = new abaplint.BuiltIn(new abaplint.Registry());
  return new Set(builtin.get([]).map((id) => id.getName()));
}

const theirs = new Set(
  [...abaplintKeywords(), ...abaplintFunctions(), ...abaplintTypes(), ...abaplintData()]
    .map((word) => word.toLowerCase())
    .filter((word) => !/^sy(st)?-/u.test(word)),
);
const ours = ourWords();

it('covers every keyword, function, type and built-in name abaplint knows', () => {
  const missing = [...theirs]
    .filter((word) => !ours.has(word) && !allowed.has(word) && !SPATIAL.test(word))
    .toSorted();
  // Where a new word goes: KEYWORDS when code never uses it as a name, CONTEXT_KEYWORDS when it
  // is also an everyday name (`flag`, `val`): those are offered by completion but read as names.
  assert.deepEqual(
    missing,
    [],
    'new in abaplint: add to the appropriate list in words.ts (e.g. FUNCTIONS for built-ins)',
  );
});

it('reads calls to every abaplint built-in function as BuiltinFunction', () => {
  const prefix = 'result = ';
  for (const name of Object.keys(abaplint.BuiltIn.methods)) {
    const source = `${prefix}${name}( arg ).`;
    const node = parser.parse(source).resolve(prefix.length, 1);
    assert.equal(node.name, 'BuiltinFunction', source);
    assert.equal(source.slice(node.from, node.to), name, source);
  }
});

it('keeps context keywords to words abaplint has and no other list has', () => {
  const others = new Set(
    Object.entries(words).flatMap(([name, list]) => (name === 'CONTEXT_KEYWORDS' ? [] : list)),
  );
  const wrong = words.CONTEXT_KEYWORDS.filter((word) => others.has(word) || !theirs.has(word));
  assert.deepEqual(wrong, [], 'in another word list, or dropped by abaplint');
});

it('keeps the allowlists free of words our lists now cover or abaplint dropped', () => {
  const stale = [...allowed].filter((word) => ours.has(word) || !theirs.has(word)).toSorted();
  assert.deepEqual(stale, []);
});

it('knows the first word of every statement abaplint parses, for completion ranking', () => {
  const firsts = abaplint.ArtifactsABAP.getStatements().flatMap((s) => s.getMatcher().first());
  const expected = firsts.map((w) => w.toUpperCase()).filter((word) => /^[A-Z][\w-]*$/u.test(word));
  assert.deepEqual(
    new Set(STATEMENT_FIRST_WORDS),
    new Set(expected),
    'update STATEMENT_FIRST_WORDS',
  );
});

it('knows every ABAP version abaplint parses', () => {
  const known = new Set(split(KNOWN_VERSIONS));
  const added = Object.values(abaplint.Version).filter((v) => !known.has(v));
  assert.deepEqual(added, [], 'new ABAP release: review its keyword documentation');
});

it('lists by hand the words abaplint does not know', () => {
  const onlyOurs = [...ours].filter((word) => !theirs.has(word)).toSorted();
  assert.deepEqual(onlyOurs, split(ONLY_LEZER), 'update ONLY_LEZER: review the words that changed');
});
