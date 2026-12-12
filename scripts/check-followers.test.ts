// Checks that KEYWORD_FOLLOWERS (packages/lezer-abap/src/followers.ts) is what abaplint's statement
// matchers give: `npm run generate:followers` updates it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import { FOLLOWERS_FILE, followersSource } from './keyword-followers.ts';

it('keeps KEYWORD_FOLLOWERS to abaplint', () => {
  assert.equal(
    readFileSync(FOLLOWERS_FILE, 'utf8'),
    followersSource(),
    'npm run generate:followers',
  );
});
