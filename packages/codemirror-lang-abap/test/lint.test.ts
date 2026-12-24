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
  type Abaplint,
  abapLinter,
  type AbapLinterConfig,
  abapWorkerLinter,
  serveAbapLinter,
} from 'codemirror-lang-abap/lint';

import { LintClient } from '../src/lint-client.ts';
import { serveAbapLinter as serveAbapLinterWorker } from '../src/lint-worker.ts';
import { parent } from './dom.ts';

const check = (doc: string, config?: AbapLinterConfig) =>
  abapLinter(abaplint, config)({ state: EditorState.create({ doc }) });

it('reuses answered checks only for the same slot, file, text and configuration', async (t) => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => {
    port1.close();
    port2.close();
  });
  const sent: string[] = [];
  port1.on('message', (message) => {
    if (message.type === 'abap-lint:check') sent.push(message.filename);
  });
  serveAbapLinter(abaplint, port1);
  const client = new LintClient(port2);
  const slot = {};
  const base = { text: 'WRITE 1.', filename: 'ztest.prog.abap', config: '{"rules":{}}' };
  const request = (owner: object, document: typeof base) =>
    new Promise((resolve, reject) => client.request(owner, document, { resolve, reject }, 5000));
  const original = await request(slot, base);
  assert.ok(Array.isArray(original));
  const next = request(slot, { ...base, text: 'WRITE 2.' });
  const cached = request(slot, { ...base });
  assert.equal(await next, undefined);
  assert.deepEqual(await cached, original);
  await request(slot, { ...base, filename: 'zother.prog.abap' });
  await request(slot, base);
  await request(slot, { ...base, config: '{"rules":{"check_syntax":true}}' });
  await request({}, base);
  client.cancel(slot);
  await request(slot, { ...base, config: '{"rules":{"check_syntax":true}}' });
  assert.deepEqual(sent, [
    base.filename,
    base.filename,
    'zother.prog.abap',
    base.filename,
    base.filename,
    base.filename,
    base.filename,
  ]);
});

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

  it('is a lint source for @codemirror/lint', async (t) => {
    // Type-checked: the diagnostics are @codemirror/lint's and the module fits `Abaplint`.
    const expected: readonly Diagnostic[] = check('IF a = 1.\n');
    assert.ok(expected.length > 0);
    const view = editor(t, 'IF a = 1.\n', linter(abapLinter(abaplint)));
    forceLinting(view);
    await until(() => shown(view).length > 0);
    assert.deepEqual(
      shown(view),
      expected.map((d) => d.message),
    );
  });

  it('falls back to error for unknown severities and clamps inverted ranges', () => {
    const fakeAbaplint = stubAbaplint({
      issues: [
        {
          getKey: () => 'custom_rule',
          getMessage: () => 'inverted',
          getSeverity: () => 'UnknownSeverity',
          getStart: () => ({ getRow: () => 1, getCol: () => 6 }),
          getEnd: () => ({ getRow: () => 1, getCol: () => 2 }),
        },
      ],
    });
    const [diag] = abapLinter(fakeAbaplint)({ state: EditorState.create({ doc: 'WRITE 1.' }) });
    assert.deepEqual(diag, {
      from: 5,
      to: 5,
      severity: 'error',
      message: 'inverted',
      source: 'abaplint:custom_rule',
    });
  });

  it('parses each document but constructs abaplint.Config only once', () => {
    let parses = 0;
    let configCalls = 0;
    const fakeAbaplint = stubAbaplint({ onConfig: () => configCalls++, onParse: () => parses++ });
    const source = abapLinter(fakeAbaplint);
    source({ state: EditorState.create({ doc: 'WRITE 1.' }) });
    source({ state: EditorState.create({ doc: 'WRITE 2.' }) });
    assert.equal(configCalls, 1);
    assert.equal(parses, 2);
  });
});

function StubMemoryFile() {}

function stubAbaplint(
  options: { onConfig?: () => void; onParse?: () => void; issues?: readonly unknown[] } = {},
): Abaplint {
  function Config() {
    options.onConfig?.();
  }
  return {
    Config: Object.assign(Config as unknown as Abaplint['Config'], {
      getDefault: () => ({ get: () => ({}) }),
    }),
    MemoryFile: StubMemoryFile as unknown as Abaplint['MemoryFile'],
    Registry: class {
      addFile() {}
      parse() {
        options.onParse?.();
      }
      findIssues() {
        return (options.issues ?? []) as ReturnType<
          InstanceType<Abaplint['Registry']>['findIssues']
        >;
      }
    },
  };
}

/** A MemoryFile that cannot be made: called with new, a function that throws. */
function brokenFile(): never {
  throw new Error('no file');
}

function throwString(): never {
  throw 'string failure';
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
    channel.port2.postMessage({
      type: 'abap-lint:check',
      ...address,
      id: 4,
      text: '',
      filename: 'zcode.prog.abap',
      config: 'null',
    });
    channel.port2.postMessage({
      type: 'abap-lint:check',
      ...address,
      id: 5,
      text: '',
      filename: 'zcode.prog.abap',
      config: '42',
    });
    channel.port2.postMessage({
      type: 'abap-lint:check',
      ...address,
      id: 2,
      text: '',
      filename: 'zcode.prog.abap',
      config: '{bad',
    });
    channel.port2.postMessage({ type: 'abap-lint:check', id: 3 });
    channel.port2.postMessage({ type: 'abap-lint:answer', ...address, issues: [] });
    channel.port2.postMessage('abap-lint:hello');
    await until(() => answers.length === 7);
    assert.deepEqual(answers.slice(1, 5), [
      { type: 'abap-lint:answer', ...address, error: 'malformed check' },
      {
        type: 'abap-lint:answer',
        ...address,
        id: 1,
        error: 'the abaplint configuration is no JSON object',
      },
      {
        type: 'abap-lint:answer',
        ...address,
        id: 4,
        error: 'the abaplint configuration is no JSON object',
      },
      {
        type: 'abap-lint:answer',
        ...address,
        id: 5,
        error: 'the abaplint configuration is no JSON object',
      },
    ]);
    assert.match(String((answers[5] as { error?: string })?.error), /JSON|property name/iu);
    assert.equal((answers[6] as { type?: string })?.type, 'abap-lint:ready');
    assert.equal(typeof (answers[6] as { session?: unknown })?.session, 'string');
  });

  it('stringifies non-Error throws from abaplint', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinterWorker({ ...abaplint, MemoryFile: throwString } as never, channel.port1);
    const answers = received(channel.port2);
    channel.port2.postMessage({
      type: 'abap-lint:check',
      client: 'c',
      id: 0,
      text: 'REPORT z.',
      filename: 'zcode.prog.abap',
      config: '{}',
    });
    await until(() => answers.length === 2);
    assert.deepEqual(answers[1], {
      type: 'abap-lint:answer',
      client: 'c',
      id: 0,
      error: 'string failure',
    });
  });

  it('returns a disposer that removes its message listener and stops replying', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const dispose = serveAbapLinterWorker(abaplint, channel.port1);
    assert.equal(getEventListeners(channel.port1, 'message').length, 1);
    const answers = received(channel.port2);
    await until(() => answers.length === 1);
    dispose();
    assert.equal(getEventListeners(channel.port1, 'message').length, 0);
    channel.port2.postMessage('abap-lint:hello');
    await turns(10);
    assert.equal(answers.length, 1);
    assert.equal((answers[0] as { type?: string })?.type, 'abap-lint:ready');
  });

  it('caches parsed Config across repeated checks with the same config', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    let configCalls = 0;
    serveAbapLinterWorker(stubAbaplint({ onConfig: () => configCalls++ }), channel.port1);
    const answers = received(channel.port2);
    for (let id = 0; id < 2; id++) {
      channel.port2.postMessage({
        type: 'abap-lint:check',
        client: 'c',
        id,
        text: 'REPORT z.',
        filename: 'zcode.prog.abap',
        config: '{}',
      });
    }
    await until(() => answers.length === 3);
    assert.equal(configCalls, 1);

    // Distinct worker sessions emit distinct non-empty session IDs, and the config cache evicts
    // the oldest entry past 16 distinct configs.
    for (let i = 1; i <= 16; i++) {
      channel.port2.postMessage({
        type: 'abap-lint:check',
        client: 'c',
        id: i + 1,
        text: 'REPORT z.',
        filename: 'zcode.prog.abap',
        config: `{"n":${i}}`,
      });
    }
    await until(() => answers.length === 19);
    assert.equal(configCalls, 17);
    // The second entry must still be cached when the first is evicted.
    channel.port2.postMessage({
      type: 'abap-lint:check',
      client: 'c',
      id: 18,
      text: 'REPORT z.',
      filename: 'zcode.prog.abap',
      config: '{"n":1}',
    });
    await until(() => answers.length === 20);
    assert.equal(configCalls, 17);
    // Original '{}' was evicted when entry 17 was added, so requesting it parses again.
    channel.port2.postMessage({
      type: 'abap-lint:check',
      client: 'c',
      id: 19,
      text: 'REPORT z.',
      filename: 'zcode.prog.abap',
      config: '{}',
    });
    await until(() => answers.length === 21);
    assert.equal(configCalls, 18);

    const ch2 = new MessageChannel();
    t.after(() => ch2.port1.close());
    serveAbapLinterWorker(abaplint, ch2.port1);
    const [r2] = await once(ch2.port2, 'message');
    const s1 = (answers[0] as { session?: string }).session;
    const s2 = (r2 as { session?: string }).session;
    assert.ok(s1 && s2 && s1 !== s2);
  });

  it('serves endpoints without a start method', () => {
    const posted: unknown[] = [];
    const dispose = serveAbapLinterWorker(abaplint, {
      addEventListener() {},
      removeEventListener() {},
      postMessage(message) {
        posted.push(message);
      },
    });
    dispose();
    assert.equal(posted.length, 1);
    assert.equal((posted[0] as { type: string }).type, 'abap-lint:ready');
  });

  it('removes its message listener if start() or postMessage(READY) throws', () => {
    for (const failOn of ['start', 'postMessage'] as const) {
      const added: unknown[] = [];
      const removed: unknown[] = [];
      const endpoint = {
        addEventListener(type: string, listener: unknown) {
          added.push([type, listener]);
        },
        removeEventListener(type: string, listener: unknown) {
          removed.push([type, listener]);
        },
        start() {
          if (failOn === 'start') throw new Error('start failed');
        },
        postMessage() {
          if (failOn === 'postMessage') throw new Error('post failed');
        },
      };
      assert.throws(
        () => serveAbapLinterWorker(abaplint, endpoint),
        failOn === 'start' ? /start failed/u : /post failed/u,
      );
      assert.equal(added.length, 1);
      assert.deepEqual(removed, added);
    }
  });
});

/** An editor on `doc` with `extensions`; destroyed on test teardown. */
function editor(
  t: TestContext,
  doc: string,
  extensions: Extension,
  errors: unknown[] = [],
): EditorView {
  const view = new EditorView({
    doc,
    extensions: [extensions, EditorView.exceptionSink.of((error) => errors.push(error))],
    parent,
  });
  t.after(() => view.destroy());
  return view;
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
    const view = editor(t, doc, abapWorkerLinter(port1, { config }));
    // A failed assertion must not leave the worker running: the test process would never exit.
    t.after(async () => {
      port1.close();
      await worker.terminate();
    });
    forceLinting(view);
    // A worker loads abaplint first, which takes seconds on a loaded machine.
    await until(() => shown(view).length > 0, performance.now() + 30_000);
    const expected = abapLinter(abaplint, { config })(view).map((d) => d.message);
    assert.deepEqual(shown(view), expected);
  });

  it('posts nothing until it lints, so an endpoint that throws harms no one', async (t) => {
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
    const view = editor(t, report('a'), abapWorkerLinter(throwing), errors);
    await tick();
    assert.equal(posted, 0);
    forceLinting(view);
    await until(() => errors.length > 0);
    assert.match(String(errors[0]), /closed/u);
  });

  it('shows the answers of every source the editor runs', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    const view = editor(t, 'REPORT zfoo.\nwrite lv_b.\n', [
      abapWorkerLinter(channel.port2, { config }),
      abapWorkerLinter(channel.port2, { config: { rules: { keyword_case: true } } }),
    ]);
    forceLinting(view);
    await until(() => shown(view).length === 2);
    assert.deepEqual(shown(view).toSorted(), [
      notFound('lv_b'),
      'Keyword should be upper case: "write"',
    ]);
  });

  it('checks each editor that shares an endpoint, one check at a time', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const checks = received(channel.port1);
    const lint = abapWorkerLinter(channel.port2, { config });
    const views = ['x', 'y', 'z'].map((name) => editor(t, report(name), lint));
    for (const view of views) forceLinting(view);
    rename(views[0]!, 'x2');
    forceLinting(views[0]!);
    serveAbapLinter(abaplint, channel.port1);
    await until(() => views.every((view) => shown(view).length > 0));
    assert.deepEqual(views.map(shown), [[notFound('x2')], [notFound('y')], [notFound('z')]]);
    // x's first document was replaced before its turn: it was never sent.
    assert.equal(checks.filter(isCheck).length, 3);
  });

  it("rejects with the worker's error and goes on checking", async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter({ ...abaplint, MemoryFile: brokenFile } as never, channel.port1);
    const errors: unknown[] = [];
    const view = editor(t, report('a'), abapWorkerLinter(channel.port2), errors);
    forceLinting(view);
    await until(() => errors.length === 1);
    rename(view, 'b');
    forceLinting(view);
    await until(() => errors.length === 2);
    assert.deepEqual(errors.map(String), ['Error: no file', 'Error: no file']);
  });

  it('asks a worker that started serving before the editor listened', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    // The worker's first READY reaches nobody: the editor is not listening yet.
    const [initial] = await once(channel.port2, 'message');
    assert.equal((initial as { type?: string })?.type, 'abap-lint:ready');
    const view = editor(t, report('a'), abapWorkerLinter(channel.port2, { config }));
    forceLinting(view);
    await until(() => shown(view).length > 0);
    assert.deepEqual(shown(view), [notFound('a')]);
  });

  it('keeps the endpoint for the next source when one leaves', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    serveAbapLinter(abaplint, channel.port1);
    const compartment = new Compartment();
    const view = editor(
      t,
      report('a'),
      compartment.of(abapWorkerLinter(channel.port2, { config })),
    );
    forceLinting(view);
    await until(() => shown(view).length > 0);
    view.dispatch({
      effects: compartment.reconfigure(abapWorkerLinter(channel.port2, { config })),
    });
    rename(view, 'b');
    forceLinting(view);
    await until(() => shown(view)[0] === notFound('b'));
    assert.equal(getEventListeners(channel.port2, 'message').length, 1);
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
    const view = editor(t, report('old'), compartment.of(lint), errors);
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
  });

  it("never shows an answered source's run over its replacement's once the run settled", async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const compartment = new Compartment();
    const sibling = linter(() => [{ from: 0, to: 1, severity: 'info', message: 'OLD sibling' }]);
    const lint = [abapWorkerLinter(channel.port2, { config }), sibling];
    const view = editor(t, report('old'), compartment.of(lint));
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
  });

  it('shows nothing of a source removed with its linter', async (t) => {
    const { view, compartment, errors, worker } = await waiting(t);
    view.dispatch({ effects: compartment.reconfigure([]) });
    await worker.answer(0, 'OLD');
    assert.deepEqual(shown(view), []);
    assert.deepEqual(errors, []);
  });

  it('sends nothing for a destroyed editor', async (t) => {
    const { view, lint, errors, worker } = await waiting(t);
    const other = editor(t, report('other'), lint);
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
  });

  it('checks the current document once a worker that timed out answers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const errors: unknown[] = [];
    const view = editor(
      t,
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
  });

  it('lints again once a worker serves that missed every check', async (t) => {
    // Date too: @codemirror/lint times its delay with Date.now.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const errors: unknown[] = [];
    const lint = abapWorkerLinter(channel.port2, { config, timeout: 5000 });
    const view = editor(t, report('first'), lint, errors);
    forceLinting(view);
    const worker = scripted(channel.port1, channel.port2);
    await until(() => worker.checks.length === 1);
    rename(view, 'second');
    forceLinting(view);
    // The first check was superseded by the edit, and only the second times out waiting for it.
    t.mock.timers.tick(5000);
    await until(() => errors.length === 1);
    const noAnswer = 'Error: the abaplint worker gave no answer in 5000 ms';
    assert.deepEqual(errors.map(String), [noAnswer]);
    // The worker answers at last, and serves: the editor lints again after its delay.
    serveAbapLinter(abaplint, channel.port1);
    await worker.answer(0, 'OLD');
    await until(() => {
      if (worker.checks.length < 2) t.mock.timers.tick(750);
      return shown(view).length > 0;
    });
    assert.deepEqual(shown(view), [notFound('second')]);
  });

  it('does not check again a document a slow worker answers late', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const errors: unknown[] = [];
    const view = editor(t, report('a'), abapWorkerLinter(channel.port2, { timeout: 50 }), errors);
    forceLinting(view);
    const worker = scripted(channel.port1, channel.port2);
    await until(() => worker.checks.length === 1);
    t.mock.timers.tick(50);
    await until(() => errors.length === 1);
    await worker.answer(0, 'late');
    await turns(10, () => t.mock.timers.tick(1000));
    assert.equal(worker.checks.length, 1);
  });

  it('checks each source of an editor once when the worker always answers late', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const errors: unknown[] = [];
    const seen = new Set<string>();
    const view = editor(
      t,
      report('a'),
      [
        abapWorkerLinter(channel.port2, { config: { one: 1 }, timeout: 50 }),
        abapWorkerLinter(channel.port2, { config: { two: 2 }, timeout: 50 }),
        linter(null, { delay: 10 }),
        EditorView.updateListener.of((u) => forEachDiagnostic(u.state, (d) => seen.add(d.message))),
      ],
      errors,
    );
    forceLinting(view);
    const worker = scripted(channel.port1, channel.port2);
    await until(() => worker.checks.length === 1);
    // Both sources time out waiting on the first check.
    t.mock.timers.tick(50);
    await until(() => errors.length === 2);
    // First check answers late: cached for source 1, relint triggers check for source 2.
    await worker.answer(0, 'one');
    await until(() => {
      if (worker.checks.length < 2) t.mock.timers.tick(10);
      return worker.checks.length === 2;
    });
    // Second check times out, then answers late: cached for source 2, relint shows both.
    t.mock.timers.tick(50);
    await until(() => errors.length === 3);
    await worker.answer(1, 'two');
    await until(() => {
      t.mock.timers.tick(10);
      return seen.size === 2;
    });
    await turns(10, () => t.mock.timers.tick(1000));
    assert.deepEqual([...seen].toSorted(), ['one', 'two']);
    assert.equal(worker.checks.length, 2);
  });
});
