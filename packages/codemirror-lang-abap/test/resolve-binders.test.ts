import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { labels, linked } from './marked.ts';

const TABLE = [
  'TYPES: BEGIN OF ty, a TYPE i, END OF ty.',
  'DATA lt TYPE STANDARD TABLE OF ty WITH EMPTY KEY.',
].join('\n');

/** Whether completion offers the name `foo` at the mark in the parentheses of a constructor. */
const offersFoo = (code: string) => labels(`x = VALUE tt( ${code} ).`)?.includes('foo');

/** The components completion offers at the mark in such parentheses. */
const members = (code: string) => labels(`${TABLE}\nx = VALUE tt( ${code} ).`);

describe('a variable FOR, LET or INIT declares', () => {
  it('is seen in its parentheses, those in them too, and not after them', () => {
    linked('x = VALUE tt( FOR «wa» IN lt ( f( ‹wa› ) ) ) + wa.');
    linked('x = VALUE tt( LET «foo» = 1 IN ( a = ‹foo› ) ) + foo.');
    linked('x = REDUCE i( INIT «n» = 0 FOR wa IN lt NEXT ‹n› = ‹n› + f( ‹n› ) ) + n.');
    linked('x = REDUCE i( INIT a = 0 «<n>» TYPE i FOR i = 1 UNTIL i > ‹<n>› NEXT ‹<n>› = 1 ).');
    linked('x = VALUE tt( FOR wa IN lt INDEX INTO «foo» ( ‹foo› ) ) + foo.');
  });

  it('hides a farther name only from where it is declared on', () => {
    linked('DATA «foo» TYPE i.', 'x = VALUE tt( FOR foo IN ‹foo› ( foo ) ).');
    linked('DATA «foo» TYPE i.', 'x = CONV i( LET foo = ‹foo› + 1 IN foo ).');
    linked('DATA «foo» TYPE i.', 'x = REDUCE i( INIT foo LIKE ‹foo› n = foo FOR foo IN foo.');
    linked('x = VALUE tt( FOR «foo» IN lt FOR foo IN ‹foo›-tab ( foo ) ).');
    linked('x = VALUE tt( FOR foo IN lt FOR «foo» IN foo-tab ( ‹foo› ) ).');
  });

  it('is offered from there on', () => {
    assert.equal(offersFoo('FOR foo IN lt§ ( foo )'), false);
    assert.equal(offersFoo('FOR foo IN lt ( § )'), true);
    assert.equal(offersFoo('LET foo = lt§ IN ( foo )'), false);
    assert.equal(offersFoo('LET foo = lt IN ( § )'), true);
    assert.equal(offersFoo('INIT foo = lt§ FOR wa IN lt NEXT foo = 1'), false);
    assert.equal(offersFoo('INIT foo = lt FOR wa IN lt NEXT foo = §'), true);
  });

  it('is typed as a line of its table, a member of a group as one of the grouped table', () => {
    assert.deepEqual(members('FOR foo IN lt ( foo-§ )'), ['a']);
    assert.deepEqual(members('INIT a = 1 foo TYPE ty n = 0 FOR wa IN lt NEXT foo-§'), ['a']);
    assert.deepEqual(members('INIT foo LIKE LINE OF lt FOR wa IN lt NEXT foo-§'), ['a']);
    assert.deepEqual(members('INIT foo = lt[ 1 ] FOR wa IN lt NEXT foo-§'), ['a']);
    assert.deepEqual(members('FOR GROUPS g OF wa IN lt GROUP BY wa-a ( wa-§ )'), ['a']);
    const group = 'FOR GROUPS g OF wa IN lt GROUP BY wa-a LET y = 1 IN';
    assert.deepEqual(members(`${group} ( LINES OF VALUE #( FOR m IN GROUP g ( m-§ ) ) )`), ['a']);
    assert.equal(members('FOR m IN GROUP other ( m-§ )'), null);
  });

  it('is none after a FOR outside parentheses', () =>
    linked('DATA «foo» TYPE i.', 'SELECT-OPTIONS s FOR ‹foo› DEFAULT ‹foo›.'));

  const unfinished = [
    'x = VALUE tt( FOR «foo» IN lt ( ‹foo›',
    'x = VALUE tt( FOR «foo» IN VALUE #( ) ( ‹foo› ) ).',
    'x = VALUE tt( FOR «foo» IN GROUP g ( ‹foo› ) ).',
    'x = VALUE tt( FOR «foo» IN GROUP ( ‹foo› ) ).',
    'x = VALUE tt( FOR «foo» IN GROUP',
    'x = VALUE tt( FOR «foo» IN',
    'x = VALUE tt( FOR «foo»',
    'x = VALUE tt( FOR GROUPS «foo»',
    'x = VALUE tt( FOR GROUPS «foo» OF',
    'x = VALUE tt( LET «foo» =',
    'x = VALUE tt( LET «foo» = 1',
    'x = VALUE tt( LET ‹foo›',
    'x = REDUCE i( INIT «foo» = 1',
    'x = REDUCE i( INIT «foo» TYPE',
    'x = REDUCE i( INIT ‹foo›',
  ];
  for (const text of unfinished) it(`may not be finished: ${text}`, () => linked(text));

  it('may be missing: FOR, LET, INIT and INDEX INTO at the end of the document', () => {
    for (const word of ['FOR', 'FOR GROUPS', 'LET', 'INIT', 'FOR wa IN lt INDEX INTO'])
      linked('DATA «foo» TYPE i.', 'WRITE ‹foo›.', `x = VALUE tt( ${word}`);
  });
});
