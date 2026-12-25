// The worker lint's protocol checks and the endpoint client's schedule, on a scripted endpoint.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { type AbapLintEndpoint, LintClient, type Slot } from '../src/lint-client.ts';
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
  /** The texts of the checks posted so far. */
  get texts(): string[] {
    return this.checks.map((check) => check.text);
  }
  /** Answers `check` with no issues, or with `fields` in place of the issues. */
  answer(check: Check | undefined, fields: object = { issues: [] }): void {
    assert.ok(check, 'no check to answer');
    this.send({ type: 'abap-lint:answer', client: check.client, id: check.id, ...fields });
  }
}

/** What asks for checks, and how often it was told that the worker serves again. */
class Editor implements Slot {
  told = 0;
  served(): void {
    this.told++;
  }
}

/** The outcome of a request: its issues ('dropped' when undefined), or its rejection's message. */
function ask(
  client: LintClient,
  slot: Slot,
  text: string | { text: string; filename?: string; config?: string },
  ms = 1000,
): Promise<unknown> {
  return new Promise((resolve) => {
    const asked = typeof text === 'string' ? { text } : text;
    const document = { filename: 'zcode.prog.abap', config: '{}', ...asked };
    const caller = {
      resolve: (issues: unknown) => resolve(issues ?? 'dropped'),
      reject: (error: Error) => resolve(error.message),
    };
    client.request(slot, document, caller, ms);
  });
}

/** What `outcome` is by now, or 'pending'. */
const soFar = (outcome: Promise<unknown>) => Promise.race([outcome, tick().then(() => 'pending')]);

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

/** The announcement of a worker that calls itself `session`. */
const announce = (session: string) => ({ type: 'abap-lint:ready', session });

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** A slot that asked and was cancelled; held weakly. */
function cancelled(client: LintClient): WeakRef<object> {
  const slot = new Editor();
  void ask(client, slot, 'a');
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

// With a time limit: a caller the client never settles would keep the run waiting for ever.
describe('the lint client', { timeout: 10_000 }, () => {
  it('posts nothing before the first check, then the hello', () => {
    const { endpoint, client } = ready();
    assert.deepEqual(endpoint.posted, []);
    assert.equal(endpoint.listeners.message.size, 0);
    void ask(client, new Editor(), 'a');
    void ask(client, new Editor(), 'b');
    assert.deepEqual(endpoint.posted, ['abap-lint:hello']);
    assert.equal(endpoint.listeners.message.size, 1);
  });

  it('has one check out at a time, whichever slots ask', async () => {
    const { endpoint, client, serve } = ready();
    const answers = ['a', 'b', 'c'].map((text) => ask(client, new Editor(), text));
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
    assert.deepEqual(endpoint.texts, ['a', 'b', 'c']);
    endpoint.answer(endpoint.checks[2]);
    assert.deepEqual(await Promise.all(answers), [[], [], []]);
  });

  it("checks a slot's latest document in the turn of the one it replaces", async () => {
    const { endpoint, client, serve } = ready();
    const slot = new Editor();
    const first = ask(client, new Editor(), 'first');
    const replaced = ask(client, slot, 'old');
    const last = ask(client, new Editor(), 'last');
    const latest = ask(client, slot, 'new');
    const again = ask(client, slot, 'new');
    assert.equal(await replaced, 'dropped');
    serve();
    endpoint.answer(endpoint.checks[0]);
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    endpoint.answer(endpoint.checks[2]);
    assert.deepEqual(endpoint.texts, ['first', 'new', 'last']);
    assert.deepEqual(await Promise.all([first, latest, again, last]), [[], [issue], [issue], []]);
  });

  it('drops a check that is out for a newer document, which waits for its answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    serve();
    const slot = new Editor();
    const old = ask(client, slot, 'old', 50);
    const latest = ask(client, slot, 'new', 100);
    assert.equal(await old, 'dropped');
    t.mock.timers.tick(60);
    assert.equal(await soFar(latest), 'pending');
    assert.deepEqual(endpoint.texts, ['old']);
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    assert.deepEqual(endpoint.texts, ['old', 'new']);
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await latest, []);
    // Its time limit went with the check: nothing is late.
    assert.equal(slot.told, 0);
  });

  it('checks the document a slot waits for once, for every caller in its own time', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    serve();
    const slot = new Editor();
    const queued = new Editor();
    const [first, behind] = [ask(client, slot, 'same', 50), ask(client, queued, 'queued', 50)];
    t.mock.timers.tick(20);
    const [second, last] = [ask(client, slot, 'same', 50), ask(client, queued, 'queued', 50)];
    t.mock.timers.tick(30);
    assert.match(String(await first), /no answer in 50 ms/u);
    assert.match(String(await behind), /no answer in 50 ms/u);
    assert.equal(await soFar(second), 'pending');
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await Promise.all([second, last]), [[issue], []]);
    assert.deepEqual(endpoint.texts, ['same', 'queued']);
  });

  it('settles what waits behind a dead worker in time, and sends none of it later', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    serve();
    const sent = ask(client, new Editor(), 'a', 50);
    t.mock.timers.tick(20);
    const queued = ask(client, new Editor(), 'b', 50);
    const patient = ask(client, new Editor(), 'c', 200);
    t.mock.timers.tick(30);
    assert.match(String(await sent), /no answer in 50 ms/u);
    assert.equal(await soFar(queued), 'pending');
    t.mock.timers.tick(20);
    assert.match(String(await queued), /no answer in 50 ms/u);
    // The first check is out for as long as the worker does not answer it.
    assert.deepEqual(endpoint.texts, ['a']);
    endpoint.answer(endpoint.checks[0]);
    assert.deepEqual(endpoint.texts, ['a', 'c']);
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await patient, []);
  });

  it('tells the slots whose checks ran out of time once the worker serves', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    const [late, unsent, asked, gone] = [new Editor(), new Editor(), new Editor(), new Editor()];
    serve();
    void ask(client, late, 'a', 50);
    for (const slot of [unsent, asked, gone]) void ask(client, slot, 'b', 50);
    t.mock.timers.tick(50);
    const next = ask(client, asked, 'c');
    client.cancel(gone);
    await tick();
    assert.equal(late.told, 0);
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await next, []);
    // The one that asked again has its answer, and the one that left wants none.
    assert.deepEqual([late.told, unsent.told, asked.told, gone.told], [1, 1, 0, 0]);
    // The late answer was not lost: its document is not checked again.
    assert.deepEqual(await ask(client, late, 'a'), [issue]);
    assert.deepEqual(endpoint.texts, ['a', 'c']);
  });

  it('tells no slot to ask again for a document the worker failed on, too late', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client, serve } = ready();
    const [failed, other] = [new Editor(), new Editor()];
    serve();
    for (const slot of [failed, other]) void ask(client, slot, 'a', 50);
    t.mock.timers.tick(50);
    endpoint.answer(endpoint.checks[0], { error: 'boom' });
    await tick();
    assert.deepEqual([failed.told, other.told], [0, 1]);
  });

  it('answers a document again without the worker, until it gets another one', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slot = new Editor();
    const first = ask(client, slot, 'a');
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    assert.deepEqual(await first, [issue]);
    // Out, then queued behind another slot's: either is dropped for the document it had before.
    const out = ask(client, slot, 'b');
    assert.deepEqual(await ask(client, slot, 'a'), [issue]);
    assert.equal(await out, 'dropped');
    const other = ask(client, new Editor(), 'other');
    const queued = ask(client, slot, 'c');
    assert.deepEqual(await ask(client, slot, 'a'), [issue]);
    assert.equal(await queued, 'dropped');
    endpoint.answer(endpoint.checks[1]);
    endpoint.answer(endpoint.checks[2]);
    assert.deepEqual(await other, []);
    assert.deepEqual(endpoint.texts, ['a', 'b', 'other']);
    // Another slot's document is its own to check.
    void ask(client, new Editor(), 'a');
    assert.deepEqual(endpoint.texts, ['a', 'b', 'other', 'a']);
  });

  it('tells documents apart by text, file name and configuration', async () => {
    const { endpoint, client, serve } = ready();
    const slot = new Editor();
    const [text, filename, config] = ['b', 'zother.prog.abap', '{"rules":{}}'];
    const documents = [{ text: 'a' }, { text }, { text, filename }, { text, filename, config }];
    // Each takes the place of the one before it, for which the slot still waits.
    const waiting = documents.map((document) => ask(client, slot, document));
    const outcomes = await Promise.all(waiting.map(soFar));
    assert.deepEqual(outcomes, ['dropped', 'dropped', 'dropped', 'pending']);
    serve();
    // The issues of the one before it are not those of the next.
    for (const document of documents) {
      endpoint.answer(endpoint.checks.at(-1));
      void ask(client, slot, document);
    }
    assert.equal(endpoint.checks.length, 1 + documents.length);
  });

  it('cancels a slot: its checks resolve dropped, and a queued one is not sent', async () => {
    const { endpoint, client, serve } = ready();
    const [out, waiting] = [new Editor(), new Editor()];
    serve();
    const sent = ask(client, out, 'a');
    const queued = ask(client, waiting, 'b');
    client.cancel(out);
    client.cancel(waiting);
    assert.deepEqual(await Promise.all([sent, queued]), ['dropped', 'dropped']);
    // The cancelled check is still out: the next goes once the worker answers it.
    const next = ask(client, new Editor(), 'c');
    assert.deepEqual(endpoint.texts, ['a']);
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(endpoint.texts, ['a', 'c']);
    assert.deepEqual(await next, []);
  });

  it('holds nothing of a cancelled slot while its check is out to a dead worker', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slot = cancelled(client);
    assert.deepEqual(endpoint.texts, ['a']);
    // A WeakRef holds its target until the job that made it ends.
    await tick();
    gc();
    assert.equal(slot.deref(), undefined);
  });

  it('takes only the answers to its own checks when clients share an endpoint', async () => {
    const { endpoint, client: one, serve } = ready();
    const other = new LintClient(endpoint);
    const mine = ask(one, new Editor(), 'mine');
    const theirs = ask(other, new Editor(), 'theirs');
    serve();
    const [check, otherCheck] = endpoint.checks;
    assert.equal(check?.id, otherCheck?.id); // each client numbers its own checks
    endpoint.answer(otherCheck, { issues: [issue] });
    endpoint.answer(check);
    assert.deepEqual(await Promise.all([mine, theirs]), [[], [issue]]);
  });

  it('rejects the check whose answer is malformed or cannot be read, and goes on', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const slot = new Editor();
    const [malformed, unreadable] = [ask(client, slot, 'a'), ask(client, new Editor(), 'b')];
    endpoint.answer(endpoint.checks[0], {});
    assert.match(String(await malformed), /malformed answer/u);
    // An error is not kept: the same document is checked again.
    const again = ask(client, slot, 'a');
    endpoint.send(null, 'messageerror');
    assert.match(String(await unreadable), /could not be read/u);
    endpoint.answer(endpoint.checks[2], { issues: [issue] });
    assert.deepEqual(await again, [issue]);
    assert.deepEqual(endpoint.texts, ['a', 'b', 'a']);
  });

  it('ignores an answer, readable or not, while no check is out', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const first = ask(client, new Editor(), 'a');
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    endpoint.answer(endpoint.checks[0]);
    endpoint.send(null, 'messageerror');
    const second = ask(client, new Editor(), 'b');
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await Promise.all([first, second]), [[issue], []]);
  });

  it('rejects every check when the handshake cannot be read, and tries it again', async () => {
    const { endpoint, client, serve } = ready();
    const failed = [ask(client, new Editor(), 'a'), ask(client, new Editor(), 'b')];
    endpoint.send(null, 'messageerror');
    const unreadable = 'the abaplint worker sent a message that could not be read';
    assert.deepEqual(await Promise.all(failed), [unreadable, unreadable]);
    const next = ask(client, new Editor(), 'c');
    assert.deepEqual(endpoint.posted, ['abap-lint:hello', 'abap-lint:hello']);
    serve();
    endpoint.answer(endpoint.checks[0]);
    assert.deepEqual(await next, []);
  });

  it('sends the check that is out again when another worker is ready', async () => {
    const { endpoint, client } = ready();
    const slot = new Editor();
    const first = ask(client, slot, 'a');
    assert.deepEqual(endpoint.texts, []);
    endpoint.send(announce('one'));
    assert.deepEqual(endpoint.texts, ['a']);
    // The same worker again, answering a second hello: it has the check.
    endpoint.send(announce('one'));
    assert.deepEqual(endpoint.texts, ['a']);
    endpoint.send(announce('two'));
    assert.deepEqual(endpoint.texts, ['a', 'a']);
    // What the first one still says of it counts no more.
    endpoint.answer(endpoint.checks[0]);
    assert.equal(await soFar(first), 'pending');
    endpoint.answer(endpoint.checks[1], { issues: [issue] });
    assert.deepEqual(await first, [issue]);
    // Nor do the issues of the second, once there is a third.
    endpoint.send(announce('three'));
    const rechecked = ask(client, slot, 'a');
    endpoint.answer(endpoint.checks[2]);
    assert.deepEqual(await rechecked, []);
  });

  it('takes a worker without a name for another one each time it is ready', async () => {
    const { endpoint, client } = ready();
    const outcome = ask(client, new Editor(), 'a');
    for (const message of ['abap-lint:ready', 'abap-lint:ready', announce('one')]) {
      endpoint.send(message);
    }
    assert.deepEqual(endpoint.texts, ['a', 'a', 'a']);
    endpoint.send('abap-lint:ready');
    endpoint.answer(endpoint.checks[3]);
    assert.deepEqual(await outcome, []);
  });

  it('forgets a check nobody waits for when another worker is ready', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { endpoint, client } = ready();
    const slot = new Editor();
    const late = ask(client, slot, 'a', 50);
    endpoint.send(announce('one'));
    t.mock.timers.tick(50);
    assert.match(String(await late), /no answer/u);
    endpoint.send(announce('two'));
    const dropped = ask(client, slot, 'b');
    const latest = ask(client, slot, 'c');
    assert.equal(await dropped, 'dropped');
    endpoint.send(announce('three'));
    endpoint.answer(endpoint.checks[2]);
    assert.deepEqual(await latest, []);
    assert.deepEqual(endpoint.texts, ['a', 'b', 'c']);
    assert.equal(slot.told, 1);
  });

  it('rejects every check when the endpoint throws, and tries again later', async () => {
    const { endpoint, client, serve } = ready();
    endpoint.failure = new Error('closed');
    assert.equal(await ask(client, new Editor(), 'a'), 'closed');
    endpoint.failure = undefined;
    const retried = ask(client, new Editor(), 'b');
    assert.deepEqual(endpoint.posted, ['abap-lint:hello']);
    serve();
    const queued = [ask(client, new Editor(), 'c'), ask(client, new Editor(), 'd')];
    endpoint.failure = new Error('cannot clone');
    endpoint.answer(endpoint.checks[0]);
    assert.deepEqual(await retried, []);
    assert.deepEqual(await Promise.all(queued), ['cannot clone', 'cannot clone']);
    // Nothing is left out: the next check goes straight to the worker.
    endpoint.failure = undefined;
    const next = ask(client, new Editor(), 'e');
    assert.deepEqual(endpoint.texts, ['b', 'e']);
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await next, []);
  });

  it('rejects the checks when the endpoint cannot be started, and tries again later', async () => {
    const { endpoint, client, serve } = ready();
    let failure: unknown = 'port closed';
    (endpoint as AbapLintEndpoint).start = () => {
      if (failure) throw failure;
    };
    assert.equal(await ask(client, new Editor(), 'a'), 'port closed');
    assert.deepEqual(endpoint.posted, []);
    failure = undefined;
    const next = ask(client, new Editor(), 'b');
    serve();
    endpoint.answer(endpoint.checks[0]);
    assert.deepEqual(await next, []);
  });

  it('rejects every check on an error event of the endpoint', async () => {
    const { endpoint, client, serve } = ready();
    serve();
    const outcomes = (event: object) => {
      const [sent, queued] = [ask(client, new Editor(), 'a'), ask(client, new Editor(), 'b')];
      endpoint.fail(event);
      return Promise.all([sent, queued]);
    };
    const crash = { message: 'Uncaught', error: new Error('oom') };
    const failed = 'the abaplint worker failed';
    assert.deepEqual(await outcomes({ message: 'crashed' }), ['crashed', 'crashed']);
    assert.deepEqual(await outcomes(crash), ['oom', 'oom']);
    assert.deepEqual(await outcomes({ message: '' }), [failed, failed]);
    assert.deepEqual(await outcomes({}), [failed, failed]);
  });

  it('asks a worker that was ready before its error for no other handshake', async () => {
    const { endpoint, client } = ready();
    const failed = ask(client, new Editor(), 'a');
    // It says so once, and answers no hello.
    endpoint.send(announce('one'));
    endpoint.fail({ message: 'crashed' });
    assert.equal(await failed, 'crashed');
    const next = ask(client, new Editor(), 'b');
    endpoint.answer(endpoint.checks[1]);
    assert.deepEqual(await next, []);
  });

  it('gives a check without a time limit the longest delay a timer takes', async (t) => {
    const timer = t.mock.method(globalThis, 'setTimeout');
    const { endpoint, client, serve } = ready();
    serve();
    const outcome = ask(client, new Editor(), 'a', Number.POSITIVE_INFINITY);
    // A timer with a longer delay, or an infinite one, runs out at once.
    assert.equal(timer.mock.calls[0]?.arguments[1], 2 ** 31 - 1);
    endpoint.answer(endpoint.checks[0], { issues: [issue] });
    assert.deepEqual(await outcome, [issue]);
  });
});
