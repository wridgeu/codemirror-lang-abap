import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import * as abaplint from '@abaplint/core';
import { type Diagnostic, linter } from '@codemirror/lint';
import { EditorState } from '@codemirror/state';
import { abapLinter, type AbapLinterConfig } from 'codemirror-lang-abap/lint';

const check = (doc: string, config?: AbapLinterConfig) =>
  abapLinter(abaplint, config)({ state: EditorState.create({ doc }) });

/** Severities of the diagnostics for an undefined name, with check_syntax at `severity`. */
const severities = (severity: string) => {
  const config = { rules: { check_syntax: { severity } } };
  return check('REPORT zfoo.\nWRITE lv_b.\n', { config }).map((d) => d.severity);
};

describe('abapLinter', () => {
  it('reports abaplint issues as diagnostics with range, severity and rule', () => {
    const doc = 'REPORT zfoo.\nSTART-OF-SELECTION.\n  WRITE lv_b.\n';
    const config = { rules: { check_syntax: true } };
    const [issue, ...rest] = check(doc, { config });
    assert.equal(rest.length, 0);
    assert.deepEqual(issue && { ...issue, text: doc.slice(issue.from, issue.to) }, {
      from: doc.indexOf('lv_b'),
      to: doc.indexOf('lv_b') + 4,
      severity: 'error',
      message: '"lv_b" not found, findTop',
      source: 'abaplint:check_syntax',
      text: 'lv_b',
    });
  });

  it("uses abaplint's default rules without a configuration", () => {
    const sources = check('REPORT zfoo.\nwrite 1.\n').map((d) => d.source);
    assert.ok(sources.includes('abaplint:keyword_case'), sources.join());
  });

  it('maps rule severities', () => {
    assert.deepEqual(severities('Warning'), ['warning']);
    assert.deepEqual(severities('Info'), ['info']);
    assert.deepEqual(severities('Error'), ['error']);
  });

  it('reads the document under the given file name', () => {
    const doc =
      'CLASS zcl_demo DEFINITION PUBLIC.\nENDCLASS.\nCLASS zcl_demo IMPLEMENTATION.\nENDCLASS.\n';
    const config = { rules: { check_syntax: true } };
    assert.deepEqual(check(doc, { filename: 'zcl_demo.clas.abap', config }), []);
  });

  it('keeps ranges inside the document', () => {
    for (const d of check('IF a = 1.')) {
      assert.ok(0 <= d.from && d.from <= d.to && d.to <= 9, JSON.stringify(d));
    }
  });

  it('is a lint source for @codemirror/lint', () => {
    // Type-checked: the diagnostics are @codemirror/lint's and the module fits `Abaplint`.
    const diagnostics: readonly Diagnostic[] = check('IF a = 1.');
    assert.ok(linter(abapLinter(abaplint)));
    assert.ok(diagnostics.length > 0);
  });
});
