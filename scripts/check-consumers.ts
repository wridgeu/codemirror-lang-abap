// `npm run check:consumers`: installs the packed packages into a temporary app with the lowest
// versions their ranges allow (CodeMirror and Lezer packages, TypeScript 5.0) and checks that the
// app keeps one copy of @codemirror/state, builds an editor (an EditorView on happy-dom's
// document) from both module formats, and type-checks strict CommonJS (.cts) and ES module (.mts)
// code against them. Then it installs an app that pins only @codemirror/state, at its lowest,
// so npm brings the newest @codemirror/view with a newer @codemirror/state of its own, and checks
// that the same run reports the second copy. Needs the network for the installs.
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
// A Worker and a MessagePort are what abapWorkerLinter takes.
export const sources = (worker: Worker, port: MessagePort) => [
  abapWorkerLinter(worker),
  abapWorkerLinter(port),
];
export const checked = [state.doc.length, abapDescription, abapWithSql, parser];
`;

// Each CodeMirror package must find the app's own @codemirror/state: a second copy breaks the
// editor with "Unrecognized extension value in extension set". Then an EditorView, from each
// module format: the ES modules are other instances than the CommonJS ones.
const runtime = (happyDom: string) => `const { createRequire } = require('node:module');
const state = require.resolve('@codemirror/state');
for (const from of ['@codemirror/view', '@codemirror/language', '@codemirror/autocomplete', 'codemirror-lang-abap']) {
  const own = createRequire(require.resolve(from)).resolve('@codemirror/state');
  if (own !== state) {
    throw new Error(from + ' loads its own @codemirror/state: ' + own +
      '. Upgrade the @codemirror packages together, so that npm ls @codemirror/state lists one version.');
  }
}
const editor = ({ EditorView }, { abap }) =>
  new EditorView({ doc: 'WRITE 1.', extensions: abap(), parent: document.body }).destroy();
import(${JSON.stringify(happyDom)}).then(async ({ Window }) => {
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, MutationObserver: window.MutationObserver });
  editor(require('@codemirror/view'), require('codemirror-lang-abap'));
  editor(await import('@codemirror/view'), await import('codemirror-lang-abap'));
  await window.happyDOM.close();
});
`;

/** Makes an app in `folder` that depends on `dependencies`, and installs it. */
function install(folder: string, dependencies: Record<string, string>): string {
  const app = join(folder, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ private: true, dependencies }));
  writeFileSync(join(app, 'consumer.cts'), consumer);
  writeFileSync(join(app, 'consumer.mts'), consumer);
  const happyDom = pathToFileURL(join(root, 'node_modules/happy-dom/lib/index.js')).href;
  writeFileSync(join(app, 'runtime.cjs'), runtime(happyDom));
  run('npm install --no-audit --no-fund --ignore-scripts', app);
  return app;
}

const temporary = (): string => mkdtempSync(join(tmpdir(), 'abap-consumers-'));
const packs = temporary();
const lowestApp = temporary();
const mixedApp = temporary();
try {
  const packed: { filename: string }[] = JSON.parse(
    execSync(`npm pack --ignore-scripts --workspaces --json --pack-destination "${packs}"`, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  );
  const tarballs = Object.fromEntries(
    packed.map(({ filename }) => [
      filename.replace(/-\d+\.\d+\.\d+\.tgz$/u, ''),
      `file:${join(packs, filename)}`,
    ]),
  );
  const pinned: Record<string, string> = { ...lowestVersions(), typescript };
  const app = install(lowestApp, { ...pinned, ...tarballs });
  run('node runtime.cjs', app);
  const tsc = 'npx tsc --noEmit --strict --module node16 --moduleResolution node16';
  run(`${tsc} consumer.cts`, app);
  run(`${tsc} consumer.mts`, app);
  process.stdout.write(`consumers check out with ${JSON.stringify(pinned)}\n`);

  const state = { '@codemirror/state': pinned['@codemirror/state'] ?? '' };
  const mixed = install(mixedApp, { ...state, ...tarballs });
  let reported = false;
  try {
    execSync('node runtime.cjs', { cwd: mixed, encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    if (!(error as { stderr: string }).stderr.includes('loads its own @codemirror/state'))
      throw error;
    reported = true;
  }
  if (!reported) {
    throw new Error(`a mixed install with ${JSON.stringify(state)} was not reported`);
  }
  process.stdout.write(`a mixed install is reported: ${JSON.stringify(state)}\n`);
} finally {
  for (const folder of [packs, lowestApp, mixedApp])
    rmSync(folder, { recursive: true, force: true });
}
