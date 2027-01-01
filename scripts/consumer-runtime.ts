// The runtime half of `npm run check:consumers`: check-consumers.ts copies it into the temporary
// app, where it runs on the packed packages, as `node runtime.mts <happy-dom's URL>`. It checks
// that every CodeMirror package finds the app's one @codemirror/state, then runs an editor with
// abap(), the lezer-abap/words entry, the lazily loaded abapDescription, SQL in EXEC SQL through
// abapWithSql with @codemirror/lang-sql, and a worker lint round trip with @abaplint/core over a
// MessageChannel.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setInterval as every } from 'node:timers/promises';
import { MessageChannel } from 'node:worker_threads';

const load = createRequire(import.meta.url);

// Each CodeMirror package must find the app's own @codemirror/state: a second copy breaks the
// editor with "Unrecognized extension value in extension set".
const state = load.resolve('@codemirror/state');
for (const from of [
  '@codemirror/view',
  '@codemirror/language',
  '@codemirror/autocomplete',
  '@codemirror/lint',
  'codemirror-lang-abap',
]) {
  const own = createRequire(load.resolve(from)).resolve('@codemirror/state');
  if (own !== state) {
    throw new Error(
      `${from} loads its own @codemirror/state: ${own}. Upgrade the @codemirror packages ` +
        'together, so that npm ls @codemirror/state lists one version.',
    );
  }
}

// codemirror-lang-abap must resolve the same local lezer-abap tarball as the app, not a nested copy.
const lezer = load.resolve('lezer-abap');
const editorLezer = createRequire(load.resolve('codemirror-lang-abap')).resolve('lezer-abap');
if (editorLezer !== lezer) {
  throw new Error(
    `codemirror-lang-abap loads its own lezer-abap: ${editorLezer} (app has ${lezer})`,
  );
}

interface Modules {
  state: typeof import('@codemirror/state');
  view: typeof import('@codemirror/view');
  language: typeof import('@codemirror/language');
  lint: typeof import('@codemirror/lint');
  sql: typeof import('@codemirror/lang-sql');
  abaplint: typeof import('@abaplint/core');
  abap: typeof import('codemirror-lang-abap');
  description: typeof import('codemirror-lang-abap/description');
  abapLint: typeof import('codemirror-lang-abap/lint');
  abapLintWorker: typeof import('codemirror-lang-abap/lint-worker');
  abapSql: typeof import('codemirror-lang-abap/sql');
  words: typeof import('lezer-abap/words');
}

const ids: Record<keyof Modules, string> = {
  state: '@codemirror/state',
  view: '@codemirror/view',
  language: '@codemirror/language',
  lint: '@codemirror/lint',
  sql: '@codemirror/lang-sql',
  abaplint: '@abaplint/core',
  abap: 'codemirror-lang-abap',
  description: 'codemirror-lang-abap/description',
  abapLint: 'codemirror-lang-abap/lint',
  abapLintWorker: 'codemirror-lang-abap/lint-worker',
  abapSql: 'codemirror-lang-abap/sql',
  words: 'lezer-abap/words',
};

/** Every module, loaded as ES modules. */
async function modules(): Promise<Modules> {
  const entries = Object.entries(ids).map(async ([key, id]) => [key, await import(id)] as const);
  return Object.fromEntries(await Promise.all(entries)) as unknown as Modules;
}

/** Resolves once `condition` holds; fails after 30 s. */
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  if (condition()) return;
  for await (const _ of every(1)) {
    if (condition()) return;
    assert.ok(Date.now() < deadline, 'the condition never held');
  }
}

/** A worker lint round trip: abaplint serves on one port, an editor lints through the other. */
async function workerLint(m: Modules, parent: HTMLElement): Promise<void> {
  assert.equal(m.abapLint.serveAbapLinter, m.abapLintWorker.serveAbapLinter);
  const { port1, port2 } = new MessageChannel();
  m.abapLintWorker.serveAbapLinter(m.abaplint, port1);
  const config = { rules: { check_syntax: true } };
  const view = new m.view.EditorView({
    doc: 'REPORT zfoo.\nWRITE lv_b.\n',
    // The lint options as the README gives them: a linter of their own, with no source.
    extensions: [
      m.abap.abap(),
      m.abapLint.abapWorkerLinter(port2, { config }),
      m.lint.linter(null, { delay: 100 }),
    ],
    parent,
  });
  try {
    m.lint.forceLinting(view);
    await until(() => m.lint.diagnosticCount(view.state) > 0);
    const found: string[] = [];
    m.lint.forEachDiagnostic(view.state, (d) => found.push(d.message));
    assert.deepEqual(found, ['"lv_b" not found, findTop']);
  } finally {
    view.destroy();
    port1.close();
  }
}

async function check(m: Modules, parent: HTMLElement): Promise<void> {
  new m.view.EditorView({ doc: 'WRITE 1.', extensions: m.abap.abap(), parent }).destroy();
  assert.ok(m.words.KEYWORDS.includes('append'));
  const described = await m.description.abapDescription.load();
  assert.equal(described.language.name, 'abap');
  const doc = 'EXEC SQL.\n  SELECT name FROM users\nENDEXEC.';
  const support = m.abapSql.abapWithSql(m.sql.sql());
  const initial = m.state.EditorState.create({ doc, extensions: support });
  assert.ok(m.language.ensureSyntaxTree(initial, doc.length, 5000));
  const sqlState = initial.update({}).state;
  // SQL's comment tokens inside EXEC SQL: the SQL language is mounted there.
  const tokens = sqlState.languageDataAt<{ line?: string }>('commentTokens', doc.indexOf('name'));
  assert.ok(
    tokens.some((t) => t.line === '--'),
    JSON.stringify(tokens),
  );
  // A lookup in an ABAP comment must still let the next lookup enter the SQL overlay.
  const amdp =
    'METHOD m BY DATABASE PROCEDURE FOR HDB LANGUAGE SQLSCRIPT.\n  " note\n  SELECT 1;\nENDMETHOD.';
  const tree = support.language.parser.parse(amdp);
  assert.equal(tree.resolveInner(amdp.indexOf('note'), 1).name, 'SqlScript');
  assert.equal(tree.resolveInner(amdp.indexOf('SELECT'), 1).name, 'Keyword');
  await workerLint(m, parent);
}

const { Window } = (await import(process.argv[2] ?? '')) as typeof import('happy-dom');
const window = new Window();
Object.assign(globalThis, {
  window,
  document: window.document,
  MutationObserver: window.MutationObserver,
});
const parent = window.document.body as unknown as HTMLElement;
await check(await modules(), parent);
await window.happyDOM.close();
