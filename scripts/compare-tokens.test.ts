// The options of compare:tokens: each is checked, and given at most once.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { compareTokensArgs } from './compare-tokens-args.ts';

it('reads the options and paths', () => {
  assert.deepEqual(compareTokensArgs(['--max=0', '--top=5', 'a.abap', 'src']), {
    top: 5,
    max: 0,
    paths: ['a.abap', 'src'],
  });
  assert.deepEqual(compareTokensArgs(['a.abap']), { top: 80, max: Infinity, paths: ['a.abap'] });
});

it('rejects an option given twice, whichever value comes last', () => {
  for (const args of [
    ['--max=nope', '--max=0'],
    ['--max=0', '--max=nope'],
    ['--top=1', '--top=2'],
  ]) {
    assert.throws(() => compareTokensArgs(args), /is given more than once/u, args.join(' '));
  }
});

it('rejects a count that is no whole number, and an unknown option', () => {
  assert.throws(() => compareTokensArgs(['--max=nope']), /--max takes a whole number/u);
  assert.throws(() => compareTokensArgs(['--top=-1']), /--top takes a whole number/u);
  assert.throws(() => compareTokensArgs(['--nope']), /Unknown option/u);
});

it('exits 2 with the usage on a bad option, and compares with valid ones', () => {
  const folder = mkdtempSync(join(tmpdir(), 'compare-tokens-'));
  after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'z.prog.abap');
  writeFileSync(file, 'REPORT z.\nWRITE 1.\n');
  const script = fileURLToPath(new URL('compare-tokens.ts', import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--conditions=abap-source', script, ...args, file], {
      encoding: 'utf8',
    });
  const good = run('--max=0', '--top=5');
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /1 files, [1-9]\d* words compared, 0 mismatches/u);
  writeFileSync(file, '* only a comment\n');
  const empty = run();
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /no words were compared/u);
  const bad = run('--top=1', '--top=2');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /is given more than once\.\nusage: compare:tokens/u);
});
