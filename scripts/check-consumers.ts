// `npm run check:consumers`: installs the packed packages into a temporary app with the lowest
// versions their ranges allow (CodeMirror and Lezer packages, TypeScript 5.0) and checks that the
// app keeps one copy of @codemirror/state, loads both module formats, and type-checks strict
// CommonJS (.cts) and ES module (.mts) code against them. Needs the network for the install.
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const typescript = '5.0.4';

interface Manifest {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const manifest = (name: string): Manifest =>
  JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));

/** The lowest version a caret range allows: `^6.3.0` gives `6.3.0`. */
function lowest(range: string): string {
  const version = /^\^(\d+\.\d+\.\d+)$/u.exec(range)?.[1];
  if (!version) throw new Error(`no lowest version for the range ${range}`);
  return version;
}

/** The third-party dependencies and peers of both packages, each at its lowest version. */
function lowestVersions(): Record<string, string> {
  const pinned: Record<string, string> = {};
  for (const name of ['lezer-abap', 'codemirror-lang-abap']) {
    const { dependencies = {}, peerDependencies = {} } = manifest(name);
    for (const [dependency, range] of Object.entries({ ...dependencies, ...peerDependencies })) {
      if (dependency !== 'lezer-abap') pinned[dependency] = lowest(range);
    }
  }
  return pinned;
}

const run = (command: string, cwd: string): void => {
  execSync(command, { cwd, stdio: 'inherit' });
};

const consumer = `import { abap } from 'codemirror-lang-abap';
import { abapDescription } from 'codemirror-lang-abap/description';
import { abapWorkerLinter } from 'codemirror-lang-abap/lint';
import { abapWithSql } from 'codemirror-lang-abap/sql';
import { parser } from 'lezer-abap';
import { EditorState } from '@codemirror/state';

const state = EditorState.create({ doc: 'WRITE 1.', extensions: abap() });
export const checked = [state.doc.length, abapDescription, abapWorkerLinter, abapWithSql, parser];
`;

// Each CodeMirror package must find the app's own @codemirror/state: a second copy breaks the
// editor with "Unrecognized extension value in extension set".
const runtime = `const { createRequire } = require('node:module');
const { EditorState } = require('@codemirror/state');
const { abap } = require('codemirror-lang-abap');
const state = require.resolve('@codemirror/state');
for (const from of ['@codemirror/view', '@codemirror/language', '@codemirror/autocomplete', 'codemirror-lang-abap']) {
  const own = createRequire(require.resolve(from)).resolve('@codemirror/state');
  if (own !== state) throw new Error(from + ' loads its own @codemirror/state: ' + own);
}
EditorState.create({ doc: 'WRITE 1.', extensions: abap() });
// The ES modules are other instances than the CommonJS ones: each format with its own.
Promise.all([import('@codemirror/state'), import('codemirror-lang-abap')]).then(([esm, lang]) =>
  esm.EditorState.create({ doc: 'WRITE 1.', extensions: lang.abap() }));
`;

const app = mkdtempSync(join(tmpdir(), 'abap-consumers-'));
try {
  const packed: { filename: string }[] = JSON.parse(
    execSync(`npm pack --ignore-scripts --workspaces --json --pack-destination "${app}"`, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  );
  const pinned = { ...lowestVersions(), typescript };
  const tarballs = Object.fromEntries(
    packed.map(({ filename }) => [
      filename.replace(/-\d+\.\d+\.\d+\.tgz$/u, ''),
      `file:./${filename}`,
    ]),
  );
  const json = { private: true, dependencies: { ...pinned, ...tarballs } };
  writeFileSync(join(app, 'package.json'), JSON.stringify(json));
  writeFileSync(join(app, 'consumer.cts'), consumer);
  writeFileSync(join(app, 'consumer.mts'), consumer);
  writeFileSync(join(app, 'runtime.cjs'), runtime);
  run('npm install --no-audit --no-fund --ignore-scripts', app);
  run('node runtime.cjs', app);
  const tsc = 'npx tsc --noEmit --strict --module node16 --moduleResolution node16';
  run(`${tsc} consumer.cts`, app);
  run(`${tsc} consumer.mts`, app);
  process.stdout.write(`consumers check out with ${JSON.stringify(pinned)}\n`);
} finally {
  rmSync(app, { recursive: true, force: true });
}
