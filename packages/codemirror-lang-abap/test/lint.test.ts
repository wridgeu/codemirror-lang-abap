import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { MessageChannel, Worker } from 'node:worker_threads';

import * as abaplint from '@abaplint/core';
import { type Diagnostic, linter } from '@codemirror/lint';
import { EditorState } from '@codemirror/state';
import {
  abapLinter,
  type AbapLinterConfig,
  abapWorkerLinter,
  serveAbapLinter,
} from 'codemirror-lang-abap/lint';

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
    const waiting = silent({ state: report('b') });
    await assert.rejects(first, /no answer in 50 ms/u);
    await assert.rejects(waiting, /still owes an earlier answer/u);
    const later = ['c', 'd', 'e'].map((name) => silent({ state: report(name) }));
    await Promise.all(later.map((rejected) => assert.rejects(rejected, /still owes/u)));
    assert.equal(received, 1); // the handshake's hello: no check went out
  });

  it('answers the checks sent before the worker serves', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    // A worker that is still loading: it takes messages, but nothing listens yet.
    channel.port1.start();
    const late = abapWorkerLinter(channel.port2, { config });
    const first = late({ state: report('a') });
    await new Promise((resolve) => setTimeout(resolve, 20));
    serveAbapLinter(abaplint, channel.port1);
    assert.deepEqual(messages([await first]), [['"a" not found, findTop']]);
  });

  it('checks again once a worker that timed out answers', async (t) => {
    const channel = new MessageChannel();
    t.after(() => channel.port1.close());
    const slow = abapWorkerLinter(channel.port2, { config, timeout: 50 });
    await assert.rejects(slow({ state: report('a') }), /no answer in 50 ms/u);
    serveAbapLinter(abaplint, channel.port1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(messages([await slow({ state: report('b') })]), [['"b" not found, findTop']]);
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
