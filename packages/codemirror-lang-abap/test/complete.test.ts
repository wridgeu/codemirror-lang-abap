import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { abap, abapCompletionPath } from 'codemirror-lang-abap';

import { abapCompletion } from '../src/complete.ts';
import { at, complete, inMethod, labels, names } from './marked.ts';

/** The path before the mark. */
function path(source: string) {
  const { state, pos } = at(source);
  return abapCompletionPath(new CompletionContext(state, pos, true));
}

describe('abapCompletionPath', () => {
  it('goes past calls and table expressions, also of a table a reference points to', () => {
    assert.deepEqual(path('x = lr->*[ 1 ]-co§'), { path: ['lr', '->', '*[ ]', '-'], name: 'co' });
    assert.deepEqual(path('x = get( )->*-§'), { path: ['get( )', '->', '*', '-'], name: '' });
  });

  for (const source of [
    // In the selector, after a comparison, a minus and a whole field symbol, and after nothing.
    'x = get( )-§>y',
    'x = lt[ 1 ]>§',
    'x = get( ) -§',
    'x = <fs>§',
    'x = ( <fs> )->§',
    '-§',
  ])
    it(`is none where no name can follow: ${source}`, () => assert.equal(path(source), null));
});

describe('keywords with a dash', () => {
  it('are offered while one of them is typed, not where another name stands before the dash', () => {
    assert.ok(labels('START-§')?.includes('START-OF-SELECTION'));
    assert.ok(labels('START-OF-§')?.includes('START-OF-SELECTION'));
    assert.ok(labels('MOVE-CORRESPONDING-§') === null);
    assert.ok(labels('LOOP-§') === null);
  });
});

/** The boost of the keyword `label` where completion offers it at the mark. */
const boost = (source: string, label: string) =>
  complete(source)?.options.find((o) => o.label === label && !o.apply)?.boost;

describe('the keywords ranked first', () => {
  it('are statements right after a period', () => {
    assert.equal(boost('LOOP AT lt INTO wa.§', 'LOOP'), 3);
    assert.equal(boost('LOOP AT lt INTO wa.§', 'INTO'), undefined);
  });

  it('are no built-in types, though some are spelled like one', () => {
    for (const source of ['§', 'READ TABLE lt §'])
      for (const { label, type, boost: rank } of complete(source)!.options)
        assert.ok(!rank || type === 'keyword', `${label}: ${type}`);
  });

  it('are not the additions of a statement a variable is named like', () => {
    assert.equal(boost('LOOP AT lt §', 'INTO'), 2);
    assert.equal(boost('loop = a + §', 'INTO'), undefined);
  });
});

describe('built-in names', () => {
  it('are offered in a static method too, but for me and super', () => {
    const offered = labels(inMethod('CLASS-METHODS run.', 'x = §').join('\n'));
    for (const name of ['string', 'condense', 'abap_true', 'sy'])
      assert.ok(offered?.includes(name), name);
    assert.ok(!offered?.includes('me') && !offered?.includes('super'));
  });
});

describe('declared names', () => {
  it('are not offered in their own declaration', () => {
    const form = 'FORM f.\n  DATA lv_a TYPE i.\n  DATA lv_b LIKE lv§.\nENDFORM.';
    assert.deepEqual(names(form), ['lv_a', 'f']);
    assert.deepEqual(names(form.replace('lv§.', 'lv_a. CLEAR lv§.')), ['lv_a', 'lv_b', 'f']);
  });

  it('are offered below the last statement of a block without its END, up to the next block', () => {
    const open = 'CLASS c IMPLEMENTATION.\n  METHOD m.\n    DATA lv TYPE i.\n';
    assert.deepEqual(names(`${open}    §\n  METHOD n.\n  ENDMETHOD.`), ['lv']);
    assert.deepEqual(names(`${open}    IF a.\n      §\nFORM f.\nENDFORM.`), ['lv', 'f']);
    assert.deepEqual(names(`${open}  ENDMETHOD.\n  §\n  METHOD n.\n  ENDMETHOD.`), []);
    assert.deepEqual(names(`${open}  ENDMETHOD.§`), []);
  });
});

describe('the name of an inline declaration past what the editor has parsed', () => {
  const lines = 'x = 1.\n'.repeat(50_000);
  const offered = (code: string) => {
    const doc = lines + code;
    const state = EditorState.create({ doc, extensions: abap() });
    assert.ok(syntaxTree(state).length < doc.length);
    const context = new CompletionContext(state, doc.length, true);
    return (abapCompletion(context) as CompletionResult | null) !== null;
  };

  it('is a new one, with nothing to offer', () => {
    for (const code of ['DATA(na', 'x = DATA(  na', 'FINAL(', 'ASSIGN x TO FIELD-SYMBOL(<na'])
      assert.equal(offered(code), false, code);
  });

  it('is none after a method or a longer name', () => {
    for (const code of [
      'x = lo->data( na',
      'x = mydata( na',
      'x = lif~data( na',
      'x = my-data( na',
    ])
      assert.equal(offered(code), true, code);
  });
});
