// `npm run check:consumers`: installs the packed packages into a temporary app with the lowest
// versions their ranges allow (CodeMirror and Lezer packages), with TypeScript 7 (`tsc`),
// TypeScript 6 (`tsc6`), @codemirror/lang-sql and @abaplint/core, runs consumer-runtime.ts there
// (one copy of @codemirror/state, an editor on happy-dom's document, the subpath entries, SQL and
// a worker lint round trip), and type-checks strict ES module (.mts) code against them. Then it
// installs an app that pins @codemirror/state at its lowest and a @codemirror/view that needs a
// newer one, so npm gives that view a second @codemirror/state of its own, and checks that the
// same run reports the second copy. Needs the network for the installs.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// Known not to share one @codemirror/state: this view needs state ^6.7.0.
const mixed = { '@codemirror/state': '6.3.0', '@codemirror/view': '6.44.3' };

interface Manifest {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface RootManifest {
  devDependencies: Record<string, string>;
}

const manifest = (name: string): Manifest =>
  JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));

const { devDependencies } = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf8'),
) as RootManifest;

function devRange(name: string): string {
  const range = devDependencies[name];
  if (!range) throw new Error(`root devDependencies lacks ${name}`);
  return range;
}

/** What the app passes in that the packages do not depend on, in the ranges this repo tests. */
function passedIn(pinLowest = false): Record<string, string> {
  const names = ['@codemirror/lang-sql', '@abaplint/core'];
  return Object.fromEntries(
    names.map((name) => {
      const range = devRange(name);
      return [name, pinLowest ? lowest(range) : range];
    }),
  );
}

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

const npmCli = process.env.npm_execpath;
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const runNode = (args: string[], cwd: string): void => {
  execFileSync(process.execPath, args, { cwd, stdio: 'inherit' });
};

const runNpm = (args: string[], cwd: string): void => {
  if (npmCli) {
    execFileSync(process.execPath, [npmCli, ...args], { cwd, stdio: 'inherit' });
  } else {
    execFileSync(npmBin, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  }
};

const runNpmCapture = (args: string[], cwd: string): string => {
  if (npmCli) {
    return execFileSync(process.execPath, [npmCli, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  }
  return execFileSync(npmBin, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: process.platform === 'win32',
  });
};

const consumer = `import {
  abap,
  abapHover,
  abapOccurrences,
  abapOutline,
  goToAbapDeclaration,
  prettyPrint,
} from 'codemirror-lang-abap';
import { abapDescription } from 'codemirror-lang-abap/description';
import { abapLinter, abapWorkerLinter, serveAbapLinter } from 'codemirror-lang-abap/lint';
import { serveAbapLinter as serveAbapLinterWorker } from 'codemirror-lang-abap/lint-worker';
import { abapWithSql } from 'codemirror-lang-abap/sql';
import { parser } from 'lezer-abap';
import { KEYWORDS } from 'lezer-abap/words';
import { linter } from '@codemirror/lint';
import { EditorState, type Extension } from '@codemirror/state';

const state = EditorState.create({ doc: 'WRITE 1.', extensions: abap() });
// A Worker, a MessagePort and a SharedWorker's port are what abapWorkerLinter takes.
export const linters = (worker: Worker, port: MessagePort, shared: SharedWorker): Extension[] => [
  abapWorkerLinter(worker, { config: { rules: { check_syntax: true } }, timeout: 1000 }),
  abapWorkerLinter(port),
  abapWorkerLinter(shared.port),
  linter(null, { delay: 100 }),
];
export const checked = [
  state.doc.length,
  abapDescription,
  abapHover,
  abapLinter,
  abapOccurrences,
  abapOutline,
  abapWithSql,
  goToAbapDeclaration,
  prettyPrint,
  parser,
  KEYWORDS,
  serveAbapLinter,
  serveAbapLinterWorker,
];
`;

/** Makes an app in `folder` that depends on `dependencies`, and installs it. */
function install(folder: string, dependencies: Record<string, string>): string {
  const app = join(folder, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ private: true, dependencies }));
  writeFileSync(join(app, 'consumer.mts'), consumer);
  copyFileSync(join(root, 'scripts/consumer-runtime.ts'), join(app, 'runtime.mts'));
  runNpm(['install', '--no-audit', '--no-fund', '--ignore-scripts'], app);
  return app;
}

const happyDom = import.meta.resolve('happy-dom');
const runtimeArgs = ['runtime.mts', happyDom];

const temporary = (): string => mkdtempSync(join(tmpdir(), 'abap-consumers-'));
const packs = temporary();
const lowestApp = temporary();
const mixedApp = temporary();
try {
  const packed: { name: string; filename: string }[] = JSON.parse(
    runNpmCapture(
      ['pack', '--ignore-scripts', '--workspaces', '--json', '--pack-destination', packs],
      root,
    ),
  );
  const tarballs = Object.fromEntries(
    packed.map(({ name, filename }) => [name, `file:${join(packs, filename)}`]),
  );
  const pinned: Record<string, string> = {
    ...lowestVersions(),
    typescript: lowest(devRange('typescript')),
    // Keep a consumer on the previous compiler generation alongside the project compiler.
    '@typescript/typescript6': '6.0.2',
  };
  const app = install(lowestApp, { ...pinned, ...passedIn(true), ...tarballs });
  runNode(runtimeArgs, app);
  const node16Flags = [
    '--noEmit',
    '--strict',
    '--module',
    'node16',
    '--moduleResolution',
    'node16',
    'consumer.mts',
  ];
  const bundlerFlags = [
    '--noEmit',
    '--strict',
    '--module',
    'esnext',
    '--moduleResolution',
    'bundler',
    'consumer.mts',
  ];
  // @typescript/typescript6 also pulls in a TS 6 binary named tsc, so .bin/tsc is ambiguous.
  for (const compiler of ['typescript/bin/tsc', '@typescript/typescript6/bin/tsc6']) {
    const path = join(app, 'node_modules', compiler);
    runNode([path, '--version'], app);
    runNode([path, ...node16Flags], app);
    runNode([path, ...bundlerFlags], app);
  }
  process.stdout.write(`consumers check out with ${JSON.stringify(pinned)}\n`);

  const mixedInstall = install(mixedApp, { ...mixed, ...passedIn(), ...tarballs });
  let reported = false;
  try {
    execFileSync(process.execPath, runtimeArgs, {
      cwd: mixedInstall,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (error) {
    const stderr =
      typeof error === 'object' && error !== null && 'stderr' in error ? error.stderr : undefined;
    if (typeof stderr !== 'string' || !stderr.includes('loads its own @codemirror/state'))
      throw error;
    reported = true;
  }
  if (!reported) {
    throw new Error(`a mixed install with ${JSON.stringify(mixed)} was not reported`);
  }
  process.stdout.write(`a mixed install is reported: ${JSON.stringify(mixed)}\n`);
} finally {
  for (const folder of [packs, lowestApp, mixedApp])
    rmSync(folder, { recursive: true, force: true });
}
