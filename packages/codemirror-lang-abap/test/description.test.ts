import assert from 'node:assert/strict';
import { it } from 'node:test';

import { LanguageDescription } from '@codemirror/language';
import { abapDescription } from 'codemirror-lang-abap/description';

import { abapLanguage } from '../src/index.ts';

it('finds ABAP by name, alias and file name', () => {
  const list = [abapDescription];
  assert.equal(LanguageDescription.matchLanguageName(list, 'ABAP'), abapDescription);
  // Markdown code fences: ```abap
  assert.equal(LanguageDescription.matchLanguageName(list, 'abap'), abapDescription);
  assert.equal(LanguageDescription.matchFilename(list, 'zcl_demo.clas.abap'), abapDescription);
  assert.equal(LanguageDescription.matchFilename(list, 'demo.js'), null);
});

it('loads the ABAP language support on demand', async () => {
  assert.equal(abapDescription.support, undefined);
  const support = await abapDescription.load();
  assert.equal(support.language, abapLanguage);
  assert.equal(abapDescription.support, support);
});
