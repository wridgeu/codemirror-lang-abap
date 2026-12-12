// `npm run pack:check`: packs both packages dry and checks that every file their package.json
// names (main, module, types and each exports target) is in the pack. Without a build there is
// no dist/, so it fails then instead of passing on a pack without the code.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { namedFiles } from './pack-files.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const packs: { name: string; files: { path: string }[] }[] = JSON.parse(
  execSync('npm pack --dry-run --json --ignore-scripts --workspaces', {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }),
);
const missing = packs.flatMap(({ name, files }) => {
  const manifest = JSON.parse(readFileSync(`${root}packages/${name}/package.json`, 'utf8'));
  const packed = new Set(files.map((file) => file.path));
  return namedFiles(manifest)
    .filter((file) => !packed.has(file))
    .map((file) => `${name}/${file}`);
});
if (packs.length !== 2 || missing.length > 0) {
  process.stderr.write(
    `the packs lack files their package.json names (run npm run build first):\n${missing.join('\n')}\n`,
  );
  process.exit(1);
}
process.stdout.write(`${packs.map((p) => `${p.name}: ${p.files.length} files`).join(', ')}\n`);
