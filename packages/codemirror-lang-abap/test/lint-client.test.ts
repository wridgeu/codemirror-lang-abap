// The worker lint's protocol checks and the endpoint client's schedule, on a scripted endpoint.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { type AbapLintEndpoint, LintClient, NoAnswer } from '../src/lint-client.ts';
import { type Check, readAnswer, readCheck, readReady } from '../src/lint-protocol.ts';

type Listener = (event: object) => void;
type EventType = 'message' | 'messageerror' | 'error';

/** An endpoint the test plays the worker of: it records what the client posts. */
class Scripted implements AbapLintEndpoint {
  readonly posted: unknown[] = [];
  readonly listeners = {
    message: new Set<Listener>(),
    messageerror: new Set<Listener>(),
    error: new Set<Listener>(),
  };
  /** Thrown by postMessage while set. */
  failure: Error | undefined;
  /** Whether the worker answers a hello. */
  serving = false;

  postMessage(message: unknown): void {
    if (this.failure) throw this.failure;
    this.posted.push(message);
    if (this.serving && message === 'abap-lint:hello') this.send('abap-lint:ready');
  }
  addEventListener(type: EventType, listener: Listener): void {
    this.listeners[type].add(listener);
  }
  removeEventListener(type: EventType, listener: Listener): void {
    this.listeners[type].delete(listener);
  }
  /** Delivers `data` as the worker's message. */
  send(data: unknown, type: EventType = 'message'): void {
    for (const listener of this.listeners[type]) listener({ data });
  }
  /** Delivers `event` as an endpoint error event. */
  fail(event: object): void {
    for (const listener of this.listeners.error) listener(event);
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

  it('distinguishes a worker session from a bare ready signal and unrelated messages', () => {
    const type = 'abap-lint:ready';
    assert.deepEqual(readReady(type), { session: undefined });
    assert.deepEqual(readReady({ type, session: 'worker-2' }), { session: 'worker-2' });
    for (const data of [
      null,
      {},
      { type },
      { type, session: 1 },
      { type: 'other', session: 'worker-2' },
    ]) {
      assert.equal(readReady(data), undefined);
    }
  });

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
      { issues: [{ ...issue, key: 0 }] },
      { issues: [{ ...issue, start: { 0: 1, 1: 2, length: 2 } }] },
      { issues: [{ ...issue, end: [1, 2, 3] }] },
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
    assert.deepEqual(readCheck({ ...sound, config: '{}' }), {
      ok: true,
      check: { ...sound, config: '{}' },
    });
    // An extra caller-supplied `malformed` property cannot spoof the malformed branch.
    assert.deepEqual(readCheck({ ...sound, config: '{}', malformed: null }), {
      ok: true,
      check: { ...sound, config: '{}' },
    });
    assert.deepEqual(readCheck({ ...sound, config: {} }), {
      ok: false,
      malformed: { client: 'c', id: 1 },
    });
    assert.deepEqual(readCheck({ ...sound, text: 1, config: '{}' }), {
      ok: false,
      malformed: { client: 'c', id: 1 },
    });
    assert.equal(readCheck({ ...sound, id: '1', config: '{}' }), undefined);
    assert.deepEqual(readCheck({ ...sound, filename: null, config: '{}' }), {
      ok: false,
      malformed: { client: 'c', id: 1 },
    });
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
    assert.equal(endpoint.posted.length, 2);
    const first = endpoint.checks[0];
    assert.ok(first);
    const { client: sender, id, ...payload } = first;
    assert.ok(sender.length > 0);
    assert.ok(Number.isInteger(id));
    assert.deepEqual(payload, {
      type: 'abap-lint:check',
      text: 'a',
      filename: 'zcode.prog.abap',
      config: '{}',
    });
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

  it('recovers after a lost reply when the worker announces READY again', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const timedOut = ask(client, {}, 'first', 10);
    assert.match(String(await timedOut), /gave no answer/u);
    assert.equal(endpoint.checks.length, 1);
    // Worker restarts and sends READY without answering the lost check.
    serve();
    const next = ask(client, {}, 'second', 500);
    assert.equal(endpoint.checks.length, 2);
    assert.equal(endpoint.checks[1]?.text, 'second');
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(await next, [issue]);
  });

  it('does not trigger whenServing retries after a late worker error for the failed slot, but wakes unrelated slots', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slotA = {};
    const slotB = {};
    const timedOutA = ask(client, slotA, 'a', 10);
    assert.match(String(await timedOutA), /gave no answer/u);
    let retriedA = 0;
    let retriedB = 0;
    client.whenServing(slotA, () => retriedA++);
    client.whenServing(slotB, () => retriedB++);
    endpoint.answer(endpoint.checks[0], { error: 'boom' });
    assert.equal(retriedA, 0);
    assert.equal(retriedB, 1);
  });

  it('requeues an in-flight check when a restarted worker sends READY before timeout', async () => {
    const { endpoint, client } = ready();
    const slot = {};
    const first = ask(client, slot, 'a', 500);
    // Worker session 1 announces READY once, receives check 0, then restarts as session 2.
    endpoint.send({ type: 'abap-lint:ready', session: 's1' });
    assert.equal(endpoint.checks.length, 1);
    // Duplicate READY from the same session (e.g. HELLO reply) must not resend check 0.
    endpoint.send({ type: 'abap-lint:ready', session: 's1' });
    assert.equal(endpoint.checks.length, 1);
    // New worker session before the first answer immediately retires and requeues check 0.
    endpoint.send({ type: 'abap-lint:ready', session: 's2' });
    assert.equal(endpoint.checks.length, 2);
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(await first, [issue]);

    // A later worker restart invalidates cached results from the previous session.
    endpoint.send({ type: 'abap-lint:ready', session: 's3' });
    const rechecked = ask(client, slot, 'a', 500);
    assert.equal(endpoint.checks.length, 3);
    endpoint.answer(endpoint.checks[2], { issues: [] });
    assert.deepEqual(await rechecked, []);
  });

  it('keeps an unanswered check reserved on duplicate same-session READY even after supersession', async () => {
    const { endpoint, client } = ready();
    const slot = {};
    const first = ask(client, slot, 'a', 500);
    endpoint.send({ type: 'abap-lint:ready', session: 's1' });
    assert.equal(endpoint.checks.length, 1);
    const second = ask(client, slot, 'b', 500);
    assert.equal(await first, 'dropped');
    // Duplicate same-session READY must not post 'b' while 'a' is still unanswered.
    endpoint.send({ type: 'abap-lint:ready', session: 's1' });
    assert.equal(endpoint.checks.length, 1);
    endpoint.answer(endpoint.checks[0]);
    assert.equal(endpoint.checks.length, 2);
    assert.equal(endpoint.checks[1]?.text, 'b');
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(await second, [issue]);
  });

  it('preserves a reentrant request triggered while superseding an in-flight check', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slot = {};
    let reentrant: Promise<unknown> | undefined;
    const first = new Promise((resolve, reject) =>
      client.request(
        slot,
        { text: 'a', filename: 'zcode.prog.abap', config: '{}' },
        {
          resolve: (value) => {
            reentrant = ask(client, slot, 'c');
            resolve(value);
          },
          reject,
        },
        500,
      ),
    );
    const second = ask(client, slot, 'b');
    assert.equal(await first, undefined);
    assert.equal(await second, 'dropped');
    endpoint.answer(endpoint.checks[0]);
    assert.equal(endpoint.checks.length, 2);
    assert.equal(endpoint.checks[1]?.text, 'c');
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(await reentrant, [issue]);
  });

  it('rolls back listeners and fails callers if endpoint.start() throws', async () => {
    const endpoint = new Scripted();
    let shouldThrow = true;
    (endpoint as AbapLintEndpoint).start = () => {
      if (shouldThrow) throw new Error('port closed');
    };
    const client = new LintClient(endpoint);
    const failed = ask(client, {}, 'a');
    assert.match(String(await failed), /port closed/u);
    assert.equal(endpoint.listeners.message.size, 0);
    assert.equal(endpoint.listeners.messageerror.size, 0);
    assert.equal(endpoint.listeners.error.size, 0);
    // Transient start failure can recover on a later request.
    shouldThrow = false;
    const next = ask(client, {}, 'b');
    endpoint.send('abap-lint:ready');
    endpoint.answer(endpoint.checks[0]);
    assert.deepEqual(await next, []);
  });

  it('accepts timeout: Infinity without immediately timing out', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const pending = ask(client, {}, 'a', Number.POSITIVE_INFINITY);
    await tick();
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    assert.deepEqual(await pending, [issue]);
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

  it('joins an in-flight check for the same slot and document without sending a duplicate', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    serve();
    const slot = {};
    const first = ask(client, slot, 'same', 50);
    t.mock.timers.tick(20);
    const second = ask(client, slot, 'same', 50);
    assert.equal(endpoint.checks.length, 1);
    t.mock.timers.tick(30);
    // First timed out, second still waits on the same in-flight check.
    assert.ok((await first) instanceof NoAnswer);
    assert.equal(await Promise.race([second, tick().then(() => 'pending')]), 'pending');
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    assert.deepEqual(await second, [issue]);
    assert.equal(endpoint.checks.length, 1);
  });

  it('supersedes an in-flight check when the same slot requests a different document', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    serve();
    const slot = {};
    const oldDoc = ask(client, slot, 'old', 50);
    assert.equal(endpoint.checks.length, 1);
    const newDoc = ask(client, slot, 'new', 100);
    assert.equal(await oldDoc, 'dropped');
    // Old timer was cleared: ticking past 50 ms does not reject anything.
    t.mock.timers.tick(60);
    assert.equal(await Promise.race([newDoc, tick().then(() => 'pending')]), 'pending');
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    assert.equal(endpoint.checks.length, 2);
    assert.equal(endpoint.checks[1]?.text, 'new');
    endpoint.answer(endpoint.checks[1], { issues: [] });
    assert.deepEqual(await newDoc, []);
  });

  it('does not cache transient errors, so the same document can be retried after messageerror', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slot = {};
    const failed = ask(client, slot, 'a');
    endpoint.send(null, 'messageerror');
    assert.match(String(await failed), /could not be read/u);
    const retried = ask(client, slot, 'a');
    assert.equal(endpoint.checks.length, 2);
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(await retried, [issue]);
  });

  it('fails in-flight and queued checks immediately on an endpoint error event', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slot = {};
    const sent = ask(client, slot, 'a', 60_000);
    const queued = ask(client, {}, 'b', 60_000);
    endpoint.fail({ message: 'worker crashed' });
    assert.deepEqual((await Promise.all([sent, queued])).map(String), [
      'Error: worker crashed',
      'Error: worker crashed',
    ]);
    // Can retry the same slot/document afterwards and also handles Error objects and empty events.
    const retried = ask(client, slot, 'a', 60_000);
    endpoint.fail({ error: new Error('oom') });
    assert.equal(String(await retried), 'Error: oom');
    const generic = ask(client, slot, 'a', 60_000);
    endpoint.fail({});
    assert.equal(String(await generic), 'Error: the abaplint worker failed');
  });

  it('flushes whenServing safely: skips cancelled slots, runs after throws, and skips on post failure', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const first = ask(client, {}, 'first');
    const a = {};
    const b = {};
    const c = {};
    const ran: string[] = [];
    client.whenServing(a, () => {
      ran.push('a');
      client.cancel(b);
      throw new Error('boom');
    });
    client.whenServing(b, () => ran.push('b'));
    client.whenServing(c, () => ran.push('c'));
    assert.throws(() => endpoint.answer(endpoint.checks[0]), /boom/u);
    assert.deepEqual(await first, []);
    assert.deepEqual(ran, ['a', 'c']);

    // Does not flush whenServing when posting the next check throws.
    let called = false;
    const out = ask(client, {}, 'out');
    const next = ask(client, {}, 'next');
    client.whenServing({}, () => {
      called = true;
    });
    endpoint.failure = new Error('broken');
    endpoint.answer(endpoint.checks.at(-1));
    assert.deepEqual(await out, []);
    assert.match(String(await next), /broken/u);
    assert.equal(called, false);
  });

  it('clears all caller timers and settles remaining callers when a callback throws', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    serve();
    const slot = {};
    const doc = { text: 'a', filename: 'zcode.prog.abap', config: '{}' };
    const settled: string[] = [];
    client.request(
      slot,
      doc,
      {
        resolve: () => {
          settled.push('first');
          throw new Error('bad caller');
        },
        reject: () => settled.push('first-reject'),
      },
      50,
    );
    client.request(
      slot,
      doc,
      {
        resolve: () => settled.push('second'),
        reject: () => settled.push('second-reject'),
      },
      50,
    );
    assert.throws(() => endpoint.answer(endpoint.checks[0], { issues: [issue] }), /bad caller/u);
    assert.deepEqual(settled, ['first', 'second']);
    // Ticking past the timeout must not reject either caller.
    t.mock.timers.tick(100);
    assert.deepEqual(settled, ['first', 'second']);
  });

  it('pumps the next queued check even when a caller callback throws', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const doc = { text: 'a', filename: 'zcode.prog.abap', config: '{}' };
    client.request(
      {},
      doc,
      {
        resolve: () => {
          throw new Error('caller threw');
        },
        reject: () => {},
      },
      1000,
    );
    const next = ask(client, {}, 'b');
    assert.throws(() => endpoint.answer(endpoint.checks[0]), /caller threw/u);
    assert.deepEqual(
      endpoint.checks.map((c) => c.text),
      ['a', 'b'],
    );
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(await next, [issue]);
  });

  it('clears a stale whenServing callback when the slot makes a newer request', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const first = ask(client, {}, 'first');
    const slot = {};
    let staleCalled = false;
    client.whenServing(slot, () => {
      staleCalled = true;
    });
    const newer = ask(client, slot, 'newer');
    endpoint.answer(endpoint.checks[0]);
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(await Promise.all([first, newer]), [[], [issue]]);
    assert.equal(staleCalled, false);
  });

  it('keeps a queued slot in place when a newer document supersedes it', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const a = {};
    const b = {};
    const c = {};
    const inFlight = ask(client, b, 'b');
    const oldA = ask(client, a, 'a1');
    const queuedC = ask(client, c, 'c');
    const newA = ask(client, a, 'a2');
    assert.equal(await oldA, 'dropped');
    endpoint.answer(endpoint.checks[0]);
    endpoint.answer(endpoint.checks[1]);
    endpoint.answer(endpoint.checks[2]);
    await Promise.all([inFlight, newA, queuedC]);
    assert.deepEqual(
      endpoint.checks.map((check) => check.text),
      ['b', 'a2', 'c'],
    );
  });

  it('throws AggregateError when multiple callers throw in the same settle batch', () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slot = {};
    const doc = { text: 'a', filename: 'zcode.prog.abap', config: '{}' };
    client.request(
      slot,
      doc,
      {
        resolve: () => {
          throw new Error('first boom');
        },
        reject: () => {},
      },
      100,
    );
    client.request(
      slot,
      doc,
      {
        resolve: () => {
          throw new Error('second boom');
        },
        reject: () => {},
      },
      100,
    );
    assert.throws(
      () => endpoint.answer(endpoint.checks[0], { issues: [issue] }),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        String(error.errors[0]) === 'Error: first boom' &&
        String(error.errors[1]) === 'Error: second boom',
    );
  });
});

it('rejects queued checks on an unreadable handshake and can retry', async () => {
  const { client, endpoint, serve } = ready();
  const first = ask(client, {}, 'a', 100);
  endpoint.send(null, 'messageerror');
  assert.match(String(await first), /could not be read/u);
  const next = ask(client, {}, 'b');
  serve();
  endpoint.answer(endpoint.checks[0]);
  assert.deepEqual(await next, []);
});
