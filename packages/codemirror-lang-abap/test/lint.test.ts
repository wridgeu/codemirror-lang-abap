import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { describe, it, type TestContext } from 'node:test';
import {
  setInterval as every,
  setTimeout as sleep,
  setImmediate as tick,
} from 'node:timers/promises';
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';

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

import { parent } from './dom.ts';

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
    const diagnostics = check('IF a = 1.');
    assert.ok(diagnostics.length > 0);
    for (const d of diagnostics) {
      assert.ok(0 <= d.from && d.from <= d.to && d.to <= 9, JSON.stringify(d));
    }
  });

  it('is a lint source for @codemirror/lint', async () => {
    // Type-checked: the diagnostics are @codemirror/lint's and the module fits `Abaplint`.
    const expected: readonly Diagnostic[] = check('IF a = 1.\n');
    assert.ok(expected.length > 0);
    const view = editor('IF a = 1.\n', linter(abapLinter(abaplint)));
    forceLinting(view);
    await until(() => shown(view).length > 0);
    assert.deepEqual(
      shown(view),
      expected.map((d) => d.message),
    );
    view.destroy();
  });
});

/** A MemoryFile that cannot be made: called with new, a function that throws. */
function brokenFile(): never {
  throw new Error('no file');
}

/** Resolves once `condition` holds, checked every millisecond; fails after 5 s. */
async function until(condition: () => boolean, deadline = performance.now() + 5000): Promise<void> {
  if (condition()) return;
  for await (const _ of every(1)) {
    if (condition()) return;
    // performance.now, as some tests mock Date.
    assert.ok(performance.now() < deadline, 'the condition never held');
  }
}

/** Resolves after `count` of until's checks, calling `each` before every one. */
function turns(count: number, each = () => {}): Promise<void> {
  let turn = 0;
  return until(() => {
    each();
    return ++turn > count;
  });
}

/** The data of the messages `port` receives, as they arrive. */
function received(port: MessagePort): unknown[] {
  const messages: unknown[] = [];
  port.on('message', (data: unknown) => messages.push(data));
  return messages;
}

const isCheck = (data: unknown) => (data as { type?: unknown })?.type === 'abap-lint:check';

describe('serveAbapLinter', () => {
  it('answers a malformed check with an error, and ignores what is no check', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    const answers = received(channel.port2);
    const address = { client: 'c', id: 0 };
    channel.port2.postMessage({ type: 'abap-lint:check', ...address, text: 1 });
    channel.port2.postMessage({
      type: 'abap-lint:check',
      ...address,
      id: 1,
      text: '',
      filename: 'zcode.prog.abap',
      config: '[]',
    });
    channel.port2.postMessage({ type: 'abap-lint:check', id: 2 });
    channel.port2.postMessage({ type: 'abap-lint:answer', ...address, issues: [] });
    channel.port2.postMessage('abap-lint:hello');
    await until(() => answers.length === 4);
    assert.deepEqual(answers.slice(1), [
      { type: 'abap-lint:answer', ...address, error: 'malformed check' },
      {
        type: 'abap-lint:answer',
        ...address,
        id: 1,
        error: 'the abaplint configuration is no JSON object',
      },
      'abap-lint:ready',
    ]);
  });
});

/** An editor on `doc` with `extensions`; the errors of its lint runs go to `errors`. */
function editor(doc: string, extensions: Extension, errors: unknown[] = []): EditorView {
  return new EditorView({
    doc,
    extensions: [extensions, EditorView.exceptionSink.of((error) => errors.push(error))],
    parent,
  });
}

/** The messages of the diagnostics the editor shows. */
function shown(view: EditorView): string[] {
  const found: string[] = [];
  forEachDiagnostic(view.state, (d) => found.push(d.message));
  return found;
}

/** Puts `name` in place of the name the report on `view` writes. */
function rename(view: EditorView, name: string): void {
  const doc = view.state.doc.toString();
  const from = doc.indexOf('WRITE ') + 6;
  view.dispatch({ changes: { from, to: doc.indexOf('.', from), insert: name } });
}

const notFound = (name: string) => `"${name}" not found, findTop`;
const report = (name: string) => `REPORT zfoo.\nWRITE ${name}.\n`;

describe('abapWorkerLinter', () => {
  const config = { rules: { check_syntax: true } };

  it('checks in a worker what abapLinter checks on the editor thread', async (t) => {
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(new URL('lint-worker.ts', import.meta.url), {
      execArgv: ['--conditions=abap-source', '--no-warnings'],
      workerData: { port: port2 },
      transferList: [port2],
    });
    const doc = 'REPORT zfoo.\nSTART-OF-SELECTION.\n  WRITE lv_b.\n';
    const view = editor(doc, abapWorkerLinter(port1, { config }));
    // A failed assertion must not leave the worker running: the test process would never exit.
    t.after(async () => {
      view.destroy();
      port1.close();
      await worker.terminate();
    });
    forceLinting(view);
    // A worker loads abaplint first, which takes seconds on a loaded machine.
    await until(() => shown(view).length > 0, performance.now() + 30_000);
    const expected = abapLinter(abaplint, { config })(view).map((d) => d.message);
    assert.deepEqual(shown(view), expected);
  });

  it('posts nothing until it lints, so an endpoint that throws harms no one', async () => {
    let posted = 0;
    const throwing = {
      postMessage() {
        posted++;
        throw new Error('closed');
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const errors: unknown[] = [];
    const view = editor(report('a'), abapWorkerLinter(throwing), errors);
    await tick();
    assert.equal(posted, 0);
    forceLinting(view);
    await until(() => errors.length > 0);
    assert.match(String(errors[0]), /closed/u);
    view.destroy();
  });

  it('shows the answers of every source the editor runs', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    const view = editor('REPORT zfoo.\nwrite lv_b.\n', [
      abapWorkerLinter(channel.port2, { config }),
      abapWorkerLinter(channel.port2, { config: { rules: { keyword_case: true } } }),
    ]);
    forceLinting(view);
    await until(() => shown(view).length === 2);
    assert.deepEqual(shown(view).toSorted(), [
      notFound('lv_b'),
      'Keyword should be upper case: "write"',
    ]);
    view.destroy();
  });

  it('checks each editor that shares an endpoint, one check at a time', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const checks = received(channel.port1);
    const lint = abapWorkerLinter(channel.port2, { config });
    const views = ['x', 'y', 'z'].map((name) => editor(report(name), lint));
    for (const view of views) forceLinting(view);
    rename(views[0]!, 'x2');
    forceLinting(views[0]!);
    serveAbapLinter(abaplint, channel.port1);
    await until(() => views.every((view) => shown(view).length > 0));
    assert.deepEqual(views.map(shown), [[notFound('x2')], [notFound('y')], [notFound('z')]]);
    // x's first document was replaced before its turn: it was never sent.
    assert.equal(checks.filter(isCheck).length, 3);
    for (const view of views) view.destroy();
  });

  it("rejects with the worker's error and goes on checking", async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter({ ...abaplint, MemoryFile: brokenFile } as never, channel.port1);
    const errors: unknown[] = [];
    const view = editor(report('a'), abapWorkerLinter(channel.port2), errors);
    forceLinting(view);
    await until(() => errors.length === 1);
    rename(view, 'b');
    forceLinting(view);
    await until(() => errors.length === 2);
    assert.deepEqual(errors.map(String), ['Error: no file', 'Error: no file']);
    view.destroy();
  });

  it('asks a worker that started serving before the editor listened', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    // The worker's first READY reaches nobody: the editor is not listening yet.
    assert.deepEqual(await once(channel.port2, 'message'), ['abap-lint:ready']);
    const view = editor(report('a'), abapWorkerLinter(channel.port2, { config }));
    forceLinting(view);
    await until(() => shown(view).length > 0);
    assert.deepEqual(shown(view), [notFound('a')]);
    view.destroy();
  });

  it('keeps the endpoint for the next source when one leaves', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    const compartment = new Compartment();
    const view = editor(report('a'), compartment.of(abapWorkerLinter(channel.port2, { config })));
    forceLinting(view);
    await until(() => shown(view).length > 0);
    view.dispatch({
      effects: compartment.reconfigure(abapWorkerLinter(channel.port2, { config })),
    });
    rename(view, 'b');
    forceLinting(view);
    await until(() => shown(view)[0] === notFound('b'));
    assert.equal(getEventListeners(channel.port2, 'message').length, 1);
    view.destroy();
  });
});

/**
 * A worker the test plays on `port`: it says it is ready, keeps the checks it gets, and answers one
 * when the test says, with a diagnostic of the message given.
 */
function scripted(port: MessagePort, client: MessagePort) {
  const checks: { client: string; id: number; text: string }[] = [];
  port.on('message', (data: unknown) => {
    if (data === 'abap-lint:hello') port.postMessage('abap-lint:ready');
    else if (isCheck(data)) checks.push(data as (typeof checks)[number]);
  });
  // Registered after the client's own listener: once it hears an answer, so has the client.
  const answers = received(client);
  /** Answers the check `index`, and resolves once the editor heard it. */
  async function answer(index: number, message: string): Promise<void> {
    await until(() => checks.length > index);
    const { client: id, id: number } = checks[index]!;
    const issue = { key: 'k', message, severity: 'Error', start: [1, 1], end: [1, 2] };
    const before = answers.length;
    port.postMessage({ type: 'abap-lint:answer', client: id, id: number, issues: [issue] });
    await until(() => answers.length > before);
    await tick();
  }
  return { checks, answer };
}

describe('abapWorkerLinter in an editor that changes its linters', () => {
  const config = { rules: { check_syntax: true } };

  /** An editor whose worker linter sits in a compartment, its check out to a slow worker. */
  async function waiting(t: TestContext) {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const compartment = new Compartment();
    const lint = abapWorkerLinter(channel.port2, { config });
    const errors: unknown[] = [];
    const view = editor(report('old'), compartment.of(lint), errors);
    forceLinting(view);
    const worker = scripted(channel.port1, channel.port2);
    await until(() => worker.checks.length === 1);
    return { view, compartment, lint, errors, worker };
  }

  it("never shows a removed source's answer over its replacement's", async (t) => {
    const { view, compartment, errors, worker } = await waiting(t);
    const replacement = linter(() => [{ from: 0, to: 6, severity: 'info', message: 'NEW' }]);
    view.dispatch({ effects: compartment.reconfigure(replacement) });
    forceLinting(view);
    await until(() => shown(view).length > 0);
    await worker.answer(0, 'OLD');
    assert.deepEqual(shown(view), ['NEW']);
    assert.deepEqual(errors, []);
    view.destroy();
  });

  it("never shows an answered source's run over its replacement's once the run settled", async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const compartment = new Compartment();
    const sibling = linter(() => [{ from: 0, to: 1, severity: 'info', message: 'OLD sibling' }]);
    const lint = [abapWorkerLinter(channel.port2, { config }), sibling];
    const view = editor(report('old'), compartment.of(lint));
    forceLinting(view);
    const worker = scripted(channel.port1, channel.port2);
    await worker.answer(0, 'OLD worker');
    await until(() => shown(view).length === 2);
    const replacement = linter(() => [{ from: 0, to: 6, severity: 'info', message: 'NEW' }]);
    view.dispatch({ effects: compartment.reconfigure(replacement) });
    forceLinting(view);
    await until(() => shown(view)[0] === 'NEW');
    // Past @codemirror/lint's 200 ms for a partial run: nothing of the old run comes back.
    await sleep(250);
    assert.deepEqual(shown(view), ['NEW']);
    view.destroy();
  });

  it('shows nothing of a source removed with its linter', async (t) => {
    const { view, compartment, errors, worker } = await waiting(t);
    view.dispatch({ effects: compartment.reconfigure([]) });
    await worker.answer(0, 'OLD');
    assert.deepEqual(shown(view), []);
    assert.deepEqual(errors, []);
    view.destroy();
  });

  it('sends nothing for a destroyed editor', async (t) => {
    const { view, lint, errors, worker } = await waiting(t);
    const other = editor(report('other'), lint);
    forceLinting(other);
    other.destroy();
    await worker.answer(0, 'OLD');
    assert.deepEqual(shown(view), ['OLD']);
    view.destroy();
    await turns(10);
    assert.equal(worker.checks.length, 1);
    assert.deepEqual(errors, []);
  });

  it('checks the current document of a source removed and installed again', async (t) => {
    const { view, compartment, lint, worker } = await waiting(t);
    view.dispatch({ effects: compartment.reconfigure([]) });
    rename(view, 'new');
    view.dispatch({ effects: compartment.reconfigure(lint) });
    forceLinting(view);
    await worker.answer(0, 'OLD');
    assert.deepEqual(shown(view), []);
    await worker.answer(1, 'NEW');
    assert.equal(worker.checks[1]?.text, report('new'));
    assert.deepEqual(shown(view), ['NEW']);
    view.destroy();
  });

  it('checks the current document once a worker that timed out answers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const errors: unknown[] = [];
    const view = editor(
      report('first'),
      abapWorkerLinter(channel.port2, { config, timeout: 50 }),
      errors,
    );
    forceLinting(view);
    t.mock.timers.tick(50);
    await until(() => errors.length > 0);
    assert.match(String(errors[0]), /no answer in 50 ms/u);
    rename(view, 'second');
    forceLinting(view);
    serveAbapLinter(abaplint, channel.port1);
    await until(() => shown(view).length > 0);
    assert.deepEqual(shown(view), [notFound('second')]);
    view.destroy();
  });

  it('lints again once a worker serves that missed every check', async (t) => {
    // Date too: @codemirror/lint times its delay with Date.now.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const errors: unknown[] = [];
    const lint = abapWorkerLinter(channel.port2, { config, timeout: 5000 });
    const view = editor(report('first'), lint, errors);
    forceLinting(view);
    const worker = scripted(channel.port1, channel.port2);
    await until(() => worker.checks.length === 1);
    rename(view, 'second');
    forceLinting(view);
    // The worker never answers the first check, and the second waits for it: both give up.
    t.mock.timers.tick(5000);
    await until(() => errors.length === 2);
    const noAnswer = 'Error: the abaplint worker gave no answer in 5000 ms';
    assert.deepEqual(errors.map(String), [noAnswer, noAnswer]);
    // The worker answers at last, and serves: the editor lints again after its delay.
    serveAbapLinter(abaplint, channel.port1);
    await worker.answer(0, 'OLD');
    await until(() => {
      if (worker.checks.length < 2) t.mock.timers.tick(750);
      return shown(view).length > 0;
    });
    assert.deepEqual(shown(view), [notFound('second')]);
    view.destroy();
  });

  it('does not check again a document a slow worker answers late', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const errors: unknown[] = [];
    const view = editor(report('a'), abapWorkerLinter(channel.port2, { timeout: 50 }), errors);
    forceLinting(view);
    const worker = scripted(channel.port1, channel.port2);
    await until(() => worker.checks.length === 1);
    t.mock.timers.tick(50);
    await until(() => errors.length === 1);
    await worker.answer(0, 'late');
    await turns(10, () => t.mock.timers.tick(1000));
    assert.equal(worker.checks.length, 1);
    view.destroy();
  });

  it('checks each source of an editor once when the worker always answers late', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    // A worker that answers every check after 80 ms, twice the time a check may take.
    const checks: { client: string; id: number; config: string }[] = [];
    channel.port1.on('message', (data: unknown) => {
      if (data === 'abap-lint:hello') channel.port1.postMessage('abap-lint:ready');
      if (!isCheck(data)) return;
      const { client, id, config: json } = data as (typeof checks)[number];
      checks.push({ client, id, config: json });
      const issue = { key: 'k', message: json, severity: 'Error', start: [1, 1], end: [1, 2] };
      setTimeout(() => {
        channel.port1.postMessage({ type: 'abap-lint:answer', client, id, issues: [issue] });
      }, 80);
    });
    const errors: unknown[] = [];
    // Every message the editor ever shows: the display may fall back to one answer right after
    // showing both (the earlier run's partial batch, see the README), too briefly to poll for.
    const seen = new Set<string>();
    const view = editor(
      report('a'),
      [
        abapWorkerLinter(channel.port2, { config: { one: 1 }, timeout: 40 }),
        abapWorkerLinter(channel.port2, { config: { two: 2 }, timeout: 40 }),
        linter(null, { delay: 10 }),
        EditorView.updateListener.of((u) => forEachDiagnostic(u.state, (d) => seen.add(d.message))),
      ],
      errors,
    );
    forceLinting(view);
    // Both late answers show: each source got its turn, and no check went twice.
    await until(() => seen.size === 2, performance.now() + 30_000);
    await sleep(300);
    assert.equal(checks.length, 2);
    view.destroy();
  });
});
