// compare:parse --require-structure fails on a file abaplint gives no structure, which would
// otherwise pass with only lezer-abap's error nodes compared.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('compare-parse.ts', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'compare-parse-'));
after(() => rmSync(folder, { recursive: true, force: true }));
// abaplint gives a METHOD outside a class no structure; lezer-abap parses it without errors.
const file = join(folder, 'z.prog.abap');
writeFileSync(file, 'REPORT z.\nMETHOD x.\nENDMETHOD.\n');

function run(target: string, ...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--conditions=abap-source', script, ...args, target],
    { encoding: 'utf8' },
  );
  assert.match(result.stdout, /^0 differences$/mu, result.stderr || result.stdout);
  return result;
}

function rejects(target: string, option: string, reason: RegExp) {
  const result = run(target, option);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, reason);
}

it('fails a file without abaplint structure with --require-structure', () => {
  assert.equal(run(file).status, 0);
  rejects(file, '--require-structure', /files without abaplint structure/u);
});

it('handles empty and comment-only files and fails them under --require-structure', () => {
  const empty = join(folder, 'empty.prog.abap');
  const comments = join(folder, 'comments.prog.abap');
  writeFileSync(empty, '');
  writeFileSync(comments, '* comment only\n" another comment\n');
  assert.equal(run(empty).status, 0);
  assert.equal(run(comments).status, 0);
  rejects(empty, '--require-structure', /no abaplint blocks compared/u);
  rejects(comments, '--require-structure', /no abaplint blocks compared/u);
});

it('requires at least one compared block in a partial corpus', () => {
  rejects(folder, '--require-blocks', /no abaplint blocks compared/u);
  writeFileSync(join(folder, 'valid.prog.abap'), 'REPORT valid.\nIF 1 = 1.\nENDIF.\n');
  assert.equal(run(folder, '--require-blocks').status, 0);
  rejects(folder, '--require-structure', /files without abaplint structure/u);
});
