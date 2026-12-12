// Checks that KEYWORD_FOLLOWERS (packages/lezer-abap/src/followers.ts) is what abaplint's statement
// matchers give: `npm run generate:followers` updates it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { it } from 'node:test';

const FOLLOWERS_FILE = new URL('../packages/lezer-abap/src/followers.ts', import.meta.url);

// The generator must not load the file it writes, or it cannot write it when it is missing.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url === FOLLOWERS_FILE.href) throw new Error('the generator loads followers.ts');
    return resolved;
  },
});
const { followersSource } = await import('./keyword-followers.ts');

it('keeps KEYWORD_FOLLOWERS to abaplint, without reading followers.ts', () => {
  assert.equal(
    readFileSync(FOLLOWERS_FILE, 'utf8'),
    followersSource(),
    'npm run generate:followers',
  );
});
