// The options of compare:tokens: each is checked, and given at most once.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('compare-tokens.ts', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'compare-tokens-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const file = join(folder, 'z.prog.abap');
writeFileSync(file, 'REPORT z.\nWRITE 1.\n');

/** The exit status and error output of compare:tokens with `args` on the file. */
function run(...args: string[]) {
  const { status, stderr } = spawnSync(
    process.execPath,
    ['--conditions=abap-source', script, ...args, file],
    { encoding: 'utf8' },
  );
  return { status, stderr };
}

it('compares with valid options', () => {
  assert.equal(run('--max=0', '--top=5').status, 0);
});

it('rejects an option given twice, whichever value comes last', () => {
  for (const args of [
    ['--max=nope', '--max=0'],
    ['--max=0', '--max=nope'],
    ['--top=1', '--top=2'],
  ]) {
    const { status, stderr } = run(...args);
    assert.equal(status, 2, args.join(' '));
    assert.match(stderr, /is given more than once/u);
  }
});

it('rejects a count that is no whole number', () => {
  assert.equal(run('--max=nope').status, 2);
  assert.equal(run('--top=-1').status, 2);
});
