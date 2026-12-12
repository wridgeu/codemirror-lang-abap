// The worker lint's protocol checks and the endpoint client's schedule, on a scripted endpoint.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { type AbapLintEndpoint, LintClient, NoAnswer } from '../src/lint-client.ts';
import { type Check, readAnswer, readCheck } from '../src/lint-protocol.ts';

type Listener = (event: object) => void;

/** An endpoint the test plays the worker of: it records what the client posts. */
class Scripted implements AbapLintEndpoint {
  readonly posted: unknown[] = [];
  readonly listeners = { message: new Set<Listener>(), messageerror: new Set<Listener>() };
  /** Thrown by postMessage while set. */
  failure: Error | undefined;
  /** Whether the worker answers a hello. */
  serving = false;

  postMessage(message: unknown): void {
    if (this.failure) throw this.failure;
    this.posted.push(message);
    if (this.serving && message === 'abap-lint:hello') this.send('abap-lint:ready');
  }
  addEventListener(type: 'message' | 'messageerror', listener: Listener): void {
    this.listeners[type].add(listener);
  }
  removeEventListener(type: 'message' | 'messageerror', listener: Listener): void {
    this.listeners[type].delete(listener);
  }
  /** Delivers `data` as the worker's message. */
  send(data: unknown, type: 'message' | 'messageerror' = 'message'): void {
    for (const listener of this.listeners[type]) listener({ data });
  }
  /** The checks posted so far. */
  get checks(): Check[] {
    return this.posted.filter((m) => readCheck(m) !== undefined) as Check[];
  }
  /** Answers `check` with no issues, or with `fields` in place of the issues. */
  answer(check: Check | undefined, fields: object = { issues: [] }): void {
    assert.ok(check, 'no check to answer');
    this.send({ type: 'abap-lint:answer', client: check.client, id: check.id, ...fields });
  }
}

/** The outcome of a request: its issues ('dropped' when undefined), or its rejection's message. */
function ask(client: LintClient, slot: object, text: string, ms = 1000): Promise<unknown> {
  return new Promise((resolve) => {
    const document = { text, filename: 'zcode.prog.abap', config: '{}' };
    client.request(
      slot,
      document,
      {
        resolve: (issues) => resolve(issues ?? 'dropped'),
        reject: (error) => resolve(error),
      },
      ms,
    );
  });
}

/** A client on a scripted endpoint, and how to start the worker serving. */
function ready() {
  const endpoint = new Scripted();
  const client = new LintClient(endpoint);
  const serve = () => {
    endpoint.serving = true;
    endpoint.send('abap-lint:ready');
  };
  return { endpoint, client, serve };
}

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** A slot that asked, waits for the worker to serve and was cancelled; held weakly. */
function cancelled(client: LintClient): WeakRef<object> {
  const slot = {};
  void ask(client, slot, 'a');
  client.whenServing(slot, () => assert.fail(`${String(slot)} was cancelled`));
  client.cancel(slot);
  return new WeakRef(slot);
}

const issue = {
  key: 'check_syntax',
  message: 'm',
  severity: 'Error',
  start: [1, 1],
  end: [1, 2],
};

describe('the lint protocol', () => {
  const address = { type: 'abap-lint:answer', client: 'c', id: 0 };

  it('reads well-formed answers to the client', () => {
    assert.deepEqual(readAnswer({ ...address, issues: [issue] }, 'c'), { id: 0, result: [issue] });
    assert.deepEqual(readAnswer({ ...address, error: 'e' }, 'c'), {
      id: 0,
      result: new Error('e'),
    });
  });

  it("ignores other clients' answers and other messages", () => {
    for (const data of [
      { ...address, client: 'other', issues: [] },
      { ...address, id: -1, issues: [] },
      { ...address, id: 0.5, issues: [] },
      { ...address, client: 1, issues: [] },
      'abap-lint:ready',
      null,
      { type: 'abap-lint:check', client: 'c', id: 0 },
    ]) {
      assert.equal(readAnswer(data, 'c'), undefined, JSON.stringify(data));
    }
  });

  it('rejects malformed answers to the client', () => {
    for (const fields of [
      {},
      { issues: 'none' },
      { issues: [{ ...issue, severity: 'Fatal' }] },
      { issues: [{ ...issue, start: [1, Number.NaN] }] },
      { issues: [{ ...issue, end: [1] }] },
      // Sparse: holes that every() skips.
      { issues: Object.assign([], { length: 1 }) },
      { issues: [{ ...issue, start: Object.assign([1], { length: 2 }) }] },
      { issues: [{ ...issue, end: Object.assign([], { length: 2, 1: 2 }) }] },
      { issues: [{ ...issue, message: undefined }] },
      { error: 1 },
    ]) {
      const read = readAnswer({ ...address, ...fields }, 'c');
      assert.match(String(read?.result), /malformed answer/u, JSON.stringify(fields));
    }
  });

  it('reads checks, and tells a malformed one it can answer from noise', () => {
    const sound = { type: 'abap-lint:check', client: 'c', id: 1, text: 't', filename: 'f' };
    assert.deepEqual(readCheck({ ...sound, config: '{}' }), { ...sound, config: '{}' });
    assert.deepEqual(readCheck({ ...sound, config: {} }), { malformed: { client: 'c', id: 1 } });
    assert.deepEqual(readCheck({ ...sound, text: 1, config: '{}' }), {
      malformed: { client: 'c', id: 1 },
    });
    assert.equal(readCheck({ ...sound, id: '1', config: '{}' }), undefined);
    assert.equal(readCheck('abap-lint:hello'), undefined);
  });
});

describe('the lint client', () => {
  it('posts nothing before the first check, then the hello', () => {
    const { endpoint, client } = ready();
    assert.deepEqual(endpoint.posted, []);
    void ask(client, {}, 'a');
    assert.deepEqual(endpoint.posted, ['abap-lint:hello']);
    assert.equal(endpoint.listeners.message.size, 1);
  });

  it('has one check out at a time, whichever slots ask', async () => {
    const { endpoint, client, serve } = ready();
    const answers = [ask(client, {}, 'a'), ask(client, {}, 'b'), ask(client, {}, 'c')];
    serve();
    assert.deepEqual(
      endpoint.checks.map((c) => c.text),
      ['a'],
    );
    endpoint.answer(endpoint.checks[0]);
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(
      endpoint.checks.map((c) => c.text),
      ['a', 'b', 'c'],
    );
    endpoint.answer(endpoint.checks[2]);
    assert.deepEqual(await Promise.all(answers), [[], [], []]);
  });

  it("checks a slot's latest document, and drops the one it replaces", async () => {
    const { endpoint, client, serve } = ready();
    const slot = {};
    const first = ask(client, {}, 'first');
    const replaced = ask(client, slot, 'old');
    const latest = ask(client, slot, 'new');
    const again = ask(client, slot, 'new');
    assert.equal(await replaced, 'dropped');
    serve();
    endpoint.answer(endpoint.checks[0]);
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(
      endpoint.checks.map((c) => c.text),
      ['first', 'new'],
    );
    assert.deepEqual(await Promise.all([first, latest, again]), [[], [issue], [issue]]);
  });

  it('settles every caller in its time, also those queued behind a dead worker', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    serve();
    const sent = ask(client, {}, 'a', 50);
    t.mock.timers.tick(20);
    const queued = ask(client, {}, 'b', 50);
    t.mock.timers.tick(30);
    assert.ok((await sent) instanceof NoAnswer);
    assert.equal(await Promise.race([queued, tick().then(() => 'pending')]), 'pending');
    t.mock.timers.tick(20);
    assert.match(String(await queued), /no answer in 50 ms/u);
    // The worker never answered: nothing more went to it.
    assert.equal(endpoint.checks.length, 1);
  });

  it('sends again once a worker that timed out answers, and says it serves', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    serve();
    const late = ask(client, {}, 'a', 50);
    t.mock.timers.tick(50);
    assert.ok((await late) instanceof NoAnswer);
    const serving = new Promise<void>((resolve) => client.whenServing({}, resolve));
    const next = ask(client, {}, 'b', 50);
    endpoint.answer(endpoint.checks[0]);
    await serving;
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await next, []);
  });

  it('cancels a slot: its checks resolve dropped, and a queued one is not sent', async () => {
    const { endpoint, client, serve } = ready();
    const [out, waiting] = [{}, {}];
    serve();
    const sent = ask(client, out, 'a');
    const queued = ask(client, waiting, 'b');
    client.cancel(out);
    client.cancel(waiting);
    assert.deepEqual(await Promise.all([sent, queued]), ['dropped', 'dropped']);
    // The cancelled check is still out: the next goes once the worker answers it.
    const next = ask(client, {}, 'c');
    assert.equal(endpoint.checks.length, 1);
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(
      endpoint.checks.map((c) => c.text),
      ['a', 'c'],
    );
    assert.deepEqual(await next, []);
  });

  it('holds nothing of a cancelled slot while its check is out to a dead worker', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slot = cancelled(client);
    assert.equal(endpoint.checks.length, 1);
    // A WeakRef holds its target until the job that made it ends.
    await tick();
    gc();
    assert.equal(slot.deref(), undefined);
    // The worker answers at last: the next check goes, and the cancelled slot's wait is gone.
    const next = ask(client, {}, 'b');
    endpoint.answer(endpoint.checks[0]);
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await next, []);
  });

  it('takes only the answers to its own checks when clients share an endpoint', async () => {
    const { endpoint, client: one, serve } = ready();
    const other = new LintClient(endpoint);
    const mine = ask(one, {}, 'mine');
    const theirs = ask(other, {}, 'theirs');
    serve();
    const [check, otherCheck] = endpoint.checks;
    assert.equal(check?.id, otherCheck?.id); // each client numbers its own checks
    endpoint.answer(otherCheck, { issues: [issue] });
    endpoint.answer(check);
    assert.deepEqual(await Promise.all([mine, theirs]), [[], [issue]]);
  });

  it('rejects a malformed answer and goes on', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const broken = ask(client, {}, 'a');
    const next = ask(client, {}, 'b');
    endpoint.answer(endpoint.checks[0], {});
    assert.match(String(await broken), /malformed answer/u);
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await next, []);
  });

  it('rejects the check that is out on a message error, and goes on', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const lost = ask(client, {}, 'a');
    const next = ask(client, {}, 'b');
    endpoint.send(null, 'messageerror');
    assert.match(String(await lost), /could not be read/u);
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await next, []);
  });

  it('rejects every waiting check when the endpoint throws, and tries again later', async () => {
    const { endpoint, client, serve } = ready();
    endpoint.failure = new Error('closed');
    assert.match(String(await ask(client, {}, 'a')), /closed/u);
    endpoint.failure = undefined;
    const retried = ask(client, {}, 'b');
    assert.deepEqual(endpoint.posted, ['abap-lint:hello']);
    serve();
    const queued = ask(client, {}, 'c');
    endpoint.failure = new Error('cannot clone');
    endpoint.answer(endpoint.checks[0]);
    assert.deepEqual((await Promise.all([retried, queued])).map(String), [
      '',
      'Error: cannot clone',
    ]);
    // Nothing is left out: the next check goes straight to the worker.
    endpoint.failure = undefined;
    const next = ask(client, {}, 'd');
    endpoint.answer(endpoint.checks.at(-1));
    assert.deepEqual(await next, []);
  });
});
