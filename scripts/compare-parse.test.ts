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

const run = (target: string, ...args: string[]) =>
  spawnSync(process.execPath, ['--conditions=abap-source', script, ...args, target]).status;

it('fails a file without abaplint structure only with --require-structure', () => {
  assert.equal(run(file), 0);
  assert.equal(run(file, '--require-structure'), 1);
});

it('handles empty and comment-only files and fails them under --require-structure', () => {
  const empty = join(folder, 'empty.prog.abap');
  const comments = join(folder, 'comments.prog.abap');
  writeFileSync(empty, '');
  writeFileSync(comments, '* comment only\n" another comment\n');
  assert.equal(run(empty), 0);
  assert.equal(run(comments), 0);
  assert.equal(run(empty, '--require-structure'), 1);
  assert.equal(run(comments, '--require-structure'), 1);
});
