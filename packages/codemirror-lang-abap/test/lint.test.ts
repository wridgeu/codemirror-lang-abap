import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { after, describe, it } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { MessageChannel, Worker } from 'node:worker_threads';

import * as abaplint from '@abaplint/core';
import { type Diagnostic, forceLinting, forEachDiagnostic, linter } from '@codemirror/lint';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  abapLinter,
  type AbapLinterConfig,
  abapWorkerLinter,
  serveAbapLinter,
} from 'codemirror-lang-abap/lint';
import { Window } from 'happy-dom';

const check = (doc: string, config?: AbapLinterConfig) =>
  abapLinter(abaplint, config)({ state: EditorState.create({ doc }) });

/** Severities of the diagnostics for an undefined name, with check_syntax at `severity`. */
const severities = (severity: string) => {
  const config = { rules: { check_syntax: { severity } } };
  return check('REPORT zfoo.\nWRITE lv_b.\n', { config }).map((d) => d.severity);
};

describe('abapLinter', () => {
  it('reports abaplint issues as diagnostics with range, severity and rule', () => {
    const doc = 'REPORT zfoo.\nSTART-OF-SELECTION.\n  WRITE lv_b.\n';
    const config = { rules: { check_syntax: true } };
    const [issue, ...rest] = check(doc, { config });
    assert.equal(rest.length, 0);
    assert.deepEqual(issue && { ...issue, text: doc.slice(issue.from, issue.to) }, {
      from: doc.indexOf('lv_b'),
      to: doc.indexOf('lv_b') + 4,
      severity: 'error',
      message: '"lv_b" not found, findTop',
      source: 'abaplint:check_syntax',
      text: 'lv_b',
    });
  });

  it("uses abaplint's default rules without a configuration", () => {
    const sources = check('REPORT zfoo.\nwrite 1.\n').map((d) => d.source);
    assert.ok(sources.includes('abaplint:keyword_case'), sources.join());
  });

  it('maps rule severities', () => {
    assert.deepEqual(severities('Warning'), ['warning']);
    assert.deepEqual(severities('Info'), ['info']);
    assert.deepEqual(severities('Error'), ['error']);
  });

  it('reads the document under the given file name', () => {
    const doc =
      'CLASS zcl_demo DEFINITION PUBLIC.\nENDCLASS.\nCLASS zcl_demo IMPLEMENTATION.\nENDCLASS.\n';
    const config = { rules: { check_syntax: true } };
    assert.deepEqual(check(doc, { filename: 'zcl_demo.clas.abap', config }), []);
  });

  it('keeps ranges inside the document', () => {
    for (const d of check('IF a = 1.')) {
      assert.ok(0 <= d.from && d.from <= d.to && d.to <= 9, JSON.stringify(d));
    }
  });

  it('is a lint source for @codemirror/lint', () => {
    // Type-checked: the diagnostics are @codemirror/lint's and the module fits `Abaplint`.
    const diagnostics: readonly Diagnostic[] = check('IF a = 1.');
    assert.ok(linter(abapLinter(abaplint)));
    assert.ok(diagnostics.length > 0);
  });
});

/** A MemoryFile that cannot be made: called with new, a function that throws. */
function brokenFile(): never {
  throw new Error('no file');
}

/** A report that writes the undeclared `name`. */
const report = (name: string) => EditorState.create({ doc: `REPORT zfoo.\nWRITE ${name}.\n` });
/** Whether `promise` settled within a turn of the event loop. */
const settled = (promise: Promise<unknown>) =>
  Promise.race([
    promise.then(
      () => 'resolved',
      () => 'rejected',
    ),
    tick().then(() => 'pending'),
  ]);
/** The messages of each check's diagnostics. */
const messages = (results: { message: string }[][]) => results.map((r) => r.map((d) => d.message));

describe('abapWorkerLinter', () => {
  const config = { rules: { check_syntax: true } };
  const doc = 'REPORT zfoo.\nSTART-OF-SELECTION.\n  WRITE lv_b.\n';
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('lint-worker.ts', import.meta.url), {
    execArgv: ['--conditions=abap-source', '--no-warnings'],
    workerData: { port: port2 },
    transferList: [port2],
  });
  after(async () => {
    port1.close();
    await worker.terminate();
  });
  const lint = abapWorkerLinter(port1, { config });

  it('checks in a worker what abapLinter checks on the editor thread', async () => {
    const state = EditorState.create({ doc });
    assert.deepEqual(await lint({ state }), abapLinter(abaplint, { config })({ state }));
  });

  it('checks only the last of the documents an editor sends while a check runs', async () => {
    const view = { state: report('a') };
    const results = ['a', 'b', 'c', 'd'].map((name) => {
      view.state = report(name);
      return lint(view);
    });
    assert.deepEqual(messages(await Promise.all(results)), [
      ['"a" not found, findTop'],
      [],
      [],
      ['"d" not found, findTop'],
    ]);
  });

  it('checks the document submitted even if the editor changes before its turn', async () => {
    const view = { state: report('first') };
    const first = lint(view);
    view.state = report('queued');
    const queued = lint(view);
    view.state = report('later');
    assert.deepEqual(messages(await Promise.all([first, queued])), [
      ['"first" not found, findTop'],
      ['"queued" not found, findTop'],
    ]);
  });

  it('checks the document of every editor that shares the source', async () => {
    const [x, y] = [{ state: report('x') }, { state: report('y') }];
    const first = lint(x);
    const other = lint(y);
    x.state = report('x2');
    const second = lint(x);
    assert.deepEqual(messages(await Promise.all([first, other, second])), [
      ['"x" not found, findTop'],
      ['"y" not found, findTop'],
      ['"x2" not found, findTop'],
    ]);
  });

  it('gives up on a worker that does not answer, and sends it nothing more', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    let received = 0;
    channel.port1.on('message', () => received++);
    const silent = abapWorkerLinter(channel.port2, { timeout: 50 });
    const first = silent({ state: report('a') });
    const waiting = ['b', 'c', 'd'].map((name) => silent({ state: report(name) }));
    await assert.rejects(first, /no answer in 50 ms/u);
    // The others wait for the worker's answer, without a request of their own.
    assert.deepEqual(await Promise.all(waiting.map(settled)), ['pending', 'pending', 'pending']);
    assert.equal(received, 1); // the handshake's hello: no check went out
  });

  it('answers the checks sent before the worker serves', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    // A worker that is still loading: the hello arrives, but nothing serves it.
    const hello = once(channel.port1, 'message');
    const late = abapWorkerLinter(channel.port2, { config });
    const first = late({ state: report('a') });
    await hello;
    serveAbapLinter(abaplint, channel.port1);
    assert.deepEqual(messages([await first]), [['"a" not found, findTop']]);
  });

  it('asks a worker that started serving before the editor listened', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    // The worker's first READY reaches nobody: the editor is not listening yet.
    assert.deepEqual(await once(channel.port2, 'message'), ['abap-lint:ready']);
    const late = abapWorkerLinter(channel.port2, { config, timeout: 10_000 });
    assert.deepEqual(messages([await late({ state: report('a') })]), [['"a" not found, findTop']]);
  });

  it('checks again once a worker that timed out answers', async (t) => {
    // Mocked timers: the first check times out when the test says, and no later one does.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const slow = abapWorkerLinter(channel.port2, { config, timeout: 50 });
    const first = slow({ state: report('a') });
    t.mock.timers.tick(50);
    await assert.rejects(first, /no answer in 50 ms/u);
    const second = slow({ state: report('b') });
    serveAbapLinter(abaplint, channel.port1);
    assert.deepEqual(messages([await second]), [['"b" not found, findTop']]);
  });

  it('shares one listener among the sources on an endpoint', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    const sources = Array.from({ length: 20 }, () => abapWorkerLinter(channel.port2, { config }));
    const results = await Promise.all(
      sources.map((source, i) => source({ state: report(`v${i}`) })),
    );
    assert.deepEqual(
      messages(results),
      sources.map((_, i) => [`"v${i}" not found, findTop`]),
    );
    assert.equal(getEventListeners(channel.port2, 'message').length, 1);
  });

  it('keeps the endpoint working after the sources on it are collected', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    let gone: ReturnType<typeof abapWorkerLinter> | null = abapWorkerLinter(channel.port2);
    await gone({ state: report('a') });
    gone = null;
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    // Comlink released an endpoint once its proxies were collected, which closed the port.
    gc();
    await tick();
    gc();
    const source = abapWorkerLinter(channel.port2, { config, timeout: 10_000 });
    assert.deepEqual(messages([await source({ state: report('b') })]), [
      ['"b" not found, findTop'],
    ]);
  });

  it("rejects with the worker's error and goes on checking", async () => {
    const channel = new MessageChannel();
    serveAbapLinter({ ...abaplint, MemoryFile: brokenFile } as never, channel.port1);
    const broken = abapWorkerLinter(channel.port2);
    const state = EditorState.create({ doc });
    await assert.rejects(broken({ state }), /no file/u);
    await assert.rejects(broken({ state }), /no file/u);
    channel.port1.close();
  });
});

const window = new Window();
// The globals EditorView reads; each test file runs in a process of its own.
Object.assign(globalThis, {
  window,
  document: window.document,
  MutationObserver: window.MutationObserver,
});
after(() => window.happyDOM.close());

type Source = ReturnType<typeof abapWorkerLinter>;

/** `source`, and the checks it ran, latest last. */
function recording(source: Source) {
  const checks: Promise<unknown>[] = [];
  const recorded: Source = (view) => {
    const run = source(view);
    checks.push(run);
    return run;
  };
  return { source: recorded, checks };
}

/**
 * An editor on `doc` with `extensions`. Lint runs only on forceLinting: the tests mock the timers
 * that schedule it, and never reach its delay.
 */
function editor(doc: string, extensions: Extension) {
  return new EditorView({
    doc,
    // A rejected check is logged: keep that out of the test output.
    extensions: [extensions, EditorView.exceptionSink.of(() => {})],
    parent: window.document.body as unknown as HTMLElement,
  });
}

/** The messages of the diagnostics the editor shows. */
function shown(view: EditorView): string[] {
  const found: string[] = [];
  forEachDiagnostic(view.state, (d) => found.push(d.message));
  return found;
}

describe('abapWorkerLinter in an editor', () => {
  const config = { rules: { check_syntax: true } };

  it('checks the current document once a worker that timed out answers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const { source, checks } = recording(abapWorkerLinter(channel.port2, { config, timeout: 50 }));
    const view = editor('REPORT zfoo.\nWRITE first.\n', linter(source));
    forceLinting(view);
    t.mock.timers.tick(50);
    await assert.rejects(checks[0] ?? Promise.resolve(), /no answer in 50 ms/u);
    view.dispatch({ changes: { from: 19, to: 24, insert: 'second' } });
    forceLinting(view);
    serveAbapLinter(abaplint, channel.port1);
    await checks[1];
    await tick();
    assert.deepEqual(shown(view), ['"second" not found, findTop']);
    view.destroy();
  });

  it('drops the late answer of a source the editor no longer runs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [old, current] = [new MessageChannel(), new MessageChannel()];
    t.after(() => {
      old.port1.close();
      current.port1.close();
    });
    const doc = 'REPORT zfoo.\nwrite lv_b.\n';
    const oldSource = abapWorkerLinter(old.port2, { config });
    const compartment = new Compartment();
    const view = editor(doc, compartment.of(linter(oldSource)));
    forceLinting(view); // the old worker does not serve yet
    // Recovery: a new source on a new worker, swapped in for the old one.
    const newConfig = { rules: { keyword_case: true } };
    const fresh = recording(abapWorkerLinter(current.port2, { config: newConfig }));
    view.dispatch({ effects: compartment.reconfigure(linter(fresh.source)) });
    serveAbapLinter(abaplint, current.port1);
    forceLinting(view);
    await fresh.checks[0];
    await tick();
    const expected = abapLinter(abaplint, { config: newConfig })(view).map((d) => d.message);
    assert.ok(expected.length > 0);
    assert.deepEqual(shown(view), expected);
    // The old worker answers late. Its source's next check goes out after that answer.
    serveAbapLinter(abaplint, old.port1);
    await oldSource({ state: report('other') });
    await tick();
    assert.deepEqual(shown(view), expected);
    view.destroy();
  });

  it('shows the answers of every source the editor runs', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    const syntax = recording(abapWorkerLinter(channel.port2, { config }));
    const style = recording(
      abapWorkerLinter(channel.port2, { config: { rules: { keyword_case: true } } }),
    );
    const view = editor('REPORT zfoo.\nwrite lv_b.\n', [
      linter(syntax.source),
      linter(style.source),
    ]);
    forceLinting(view);
    await Promise.all([...syntax.checks, ...style.checks]);
    await tick();
    assert.deepEqual(shown(view).toSorted(), [
      '"lv_b" not found, findTop',
      'Keyword should be upper case: "write"',
    ]);
    view.destroy();
  });
});
