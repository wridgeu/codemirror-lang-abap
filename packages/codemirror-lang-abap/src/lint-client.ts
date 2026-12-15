// The editor's side of an endpoint: the handshake, and the schedule of the checks every source on
// the endpoint sends. Transport and callers are kept apart: one check at most is out at a time,
// held until the worker answers it, while every caller settles in its own time limit.
import {
  check,
  dataOf,
  HELLO,
  type Issue,
  type LintMessage,
  readAnswer,
  readReady,
} from './lint-protocol.ts';

/**
 * What abapWorkerLinter and serveAbapLinter talk through: a Worker, a worker's global scope, a
 * MessagePort or a SharedWorker's `port`. It stays the app's: neither closes it, however many
 * sources use it.
 */
export interface AbapLintEndpoint {
  postMessage(message: unknown): void;
  addEventListener(
    type: 'message' | 'messageerror' | 'error',
    listener: (event: object) => void,
  ): void;
  removeEventListener(
    type: 'message' | 'messageerror' | 'error',
    listener: (event: object) => void,
  ): void;
  /** Starts a MessagePort's messages. */
  start?(): void;
}

// The timers browsers, workers and Node share: the package compiles against the ES library only.
declare function setTimeout(run: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;

/** Who waits for a check. Each is settled exactly once, synchronously, by the client. */
export interface Caller {
  /** The issues, or undefined when the check was dropped unchecked (superseded or cancelled). */
  resolve(issues: Issue[] | undefined): void;
  reject(error: Error): void;
}

/** The rejection of a check the worker did not answer in time. */
export class NoAnswer extends Error {
  constructor(ms: number) {
    super(`the abaplint worker gave no answer in ${ms} ms`);
  }
}

/** The text and file name to check, and the configuration as JSON. */
interface Document {
  text: string;
  filename: string;
  config: string;
}

/** A check to send, and the callers that wait for it, each with its timer. */
interface Pending {
  slot: object;
  document: Document;
  callers: Map<Caller, unknown>;
}

const same = (a: Document, b: Document) =>
  a.text === b.text && a.filename === b.filename && a.config === b.config;

/** What the worker said of a check: its issues, or an error. */
type Result = Issue[] | Error;

const deliver = (result: Result) => (caller: Caller) =>
  result instanceof Error ? caller.reject(result) : caller.resolve(result);

function errorOf(event: object): Error {
  const { error, message } = event as { error?: unknown; message?: unknown };
  if (error instanceof Error) return error;
  if (typeof message === 'string' && message) return new Error(message);
  return new Error('the abaplint worker failed');
}

function rethrow(failures: unknown[], message: string): void {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, message);
}

function settle(pending: Pending, done: (caller: Caller) => void): void {
  const callers = [...pending.callers];
  pending.callers.clear();
  for (const [, timer] of callers) if (timer !== undefined) clearTimeout(timer);
  const failures: unknown[] = [];
  for (const [caller] of callers) {
    try {
      done(caller);
    } catch (error) {
      failures.push(error);
    }
  }
  rethrow(failures, 'lint callers failed');
}

function settleSuperseded(...staleList: readonly (Pending | undefined)[]): void {
  const failures: unknown[] = [];
  for (const stale of staleList) {
    if (!stale) continue;
    try {
      settle(stale, (waiting) => waiting.resolve(undefined));
    } catch (error) {
      failures.push(error);
    }
  }
  rethrow(failures, 'lint callers failed');
}

const MAX_TIMEOUT = 0x7fffffff;

type ConnectionState =
  | { kind: 'idle' }
  | { kind: 'listening' }
  | { kind: 'handshaking' }
  | { kind: 'ready'; session: string | undefined };

type InFlightState =
  | { kind: 'idle' }
  | { kind: 'active'; id: number; pending: Pending }
  | { kind: 'orphaned'; id: number };

/** The client of one endpoint. Every source on the endpoint sends its checks through it. */
export class LintClient {
  readonly #endpoint: AbapLintEndpoint;
  // Two clients may share an endpoint (two copies of this module): ids tell their answers apart.
  readonly #id = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  #next = 0;
  #generation = 0;
  #conn: ConnectionState = { kind: 'idle' };
  readonly #onMessage = (event: object): void => this.#receive(dataOf(event));
  readonly #onMessageError = (): void =>
    this.#answered(new Error('the abaplint worker sent a message that could not be read'));
  readonly #onError = (event: object): void => this.#fail(errorOf(event));
  /** The checks to send, each slot's latest, in the order the slots first asked. */
  readonly #queue = new Map<object, Pending>();
  /**
   * The check the worker has and has not answered, held until it answers. Detaching a slot moves
   * it to `orphaned` so a worker that never answers keeps no editor alive.
   */
  #inFlight: InFlightState = { kind: 'idle' };
  /**
   * Each slot's last answered issues. The same document again gets its issues unsent, so a slot
   * the worker served (in time or late) never takes the endpoint again for that document. Errors
   * are not cached, so transient worker/transport failures can be retried.
   */
  readonly #results = new WeakMap<
    object,
    { generation: number; document: Document; issues: Issue[] }
  >();
  /** What each slot runs once the worker serves again. */
  readonly #serving = new Map<object, () => void>();

  constructor(endpoint: AbapLintEndpoint) {
    this.#endpoint = endpoint;
  }

  /**
   * Checks `document` for `caller` in `ms` milliseconds at most, counted from now. A slot (an
   * editor, say) has one check waiting at most: a newer document replaces the one it waits with
   * (or supersedes one already in flight), whose callers get undefined, and keeps its place in
   * the queue; the same document again joins. A document the worker answered with issues for the
   * slot last settles at once with those issues.
   */
  request(slot: object, document: Document, caller: Caller, ms: number): void {
    this.#serving.delete(slot);
    const known = this.#results.get(slot);
    if (known && known.generation === this.#generation && same(known.document, document)) {
      const sentPending = this.#detachSent(slot);
      const queuedPending = this.#detachQueued(slot);
      const failures: unknown[] = [];
      for (const pending of [sentPending, queuedPending]) {
        if (!pending) continue;
        try {
          settle(pending, (waiting) => waiting.resolve(undefined));
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        caller.resolve(known.issues);
      } catch (error) {
        failures.push(error);
      }
      rethrow(failures, 'lint callers failed');
      return;
    }
    const sentState = this.#joinOrSupersedeSent(slot, document, caller, ms);
    if (sentState === 'joined') return;
    const replaced = this.#enqueue(slot, document, caller, ms);
    try {
      settleSuperseded(replaced, sentState);
    } finally {
      if (this.#greet()) this.#pump();
    }
  }

  #joinOrSupersedeSent(
    slot: object,
    document: Document,
    caller: Caller,
    ms: number,
  ): 'joined' | Pending | undefined {
    const flight = this.#inFlight;
    if (flight.kind !== 'active' || flight.pending.slot !== slot) return undefined;
    if (same(flight.pending.document, document)) {
      flight.pending.callers.set(caller, this.#schedule(flight.pending, caller, ms));
      return 'joined';
    }
    this.#inFlight = { kind: 'orphaned', id: flight.id };
    return flight.pending;
  }

  #enqueue(slot: object, document: Document, caller: Caller, ms: number): Pending | undefined {
    let pending = this.#queue.get(slot);
    if (pending && !same(pending.document, document)) {
      const replaced = pending;
      pending = { slot, document, callers: new Map() };
      // Register caller before settling `replaced` so a reentrant request settles this caller too.
      pending.callers.set(caller, this.#schedule(pending, caller, ms));
      this.#queue.set(slot, pending);
      return replaced;
    }
    if (!pending) this.#queue.set(slot, (pending = { slot, document, callers: new Map() }));
    pending.callers.set(caller, this.#schedule(pending, caller, ms));
    return undefined;
  }

  #schedule(pending: Pending, caller: Caller, ms: number): unknown {
    if (ms === Number.POSITIVE_INFINITY) return undefined;
    const delay = Number.isFinite(ms) ? Math.min(Math.max(0, ms), MAX_TIMEOUT) : 0;
    return setTimeout(() => this.#expire(pending, caller, ms), delay);
  }

  /** Settles the callers of `slot` with undefined; an answer the worker still sends is dropped. */
  cancel(slot: object): void {
    const queuedPending = this.#detachQueued(slot);
    this.#serving.delete(slot);
    this.#results.delete(slot);
    const sentPending = this.#detachSent(slot);
    const failures: unknown[] = [];
    for (const pending of [queuedPending, sentPending]) {
      if (!pending) continue;
      try {
        settle(pending, (caller) => caller.resolve(undefined));
      } catch (error) {
        failures.push(error);
      }
    }
    rethrow(failures, 'lint callers failed');
  }

  /**
   * Runs `then` once the worker is ready for the next check: a late answer, or a late handshake.
   * A slot waits once, for its latest `then`; cancelling the slot drops it.
   */
  whenServing(slot: object, then: () => void): void {
    this.#serving.set(slot, then);
  }

  /** Detaches the check `slot` has in flight without settling it yet. */
  #detachSent(slot: object): Pending | undefined {
    const flight = this.#inFlight;
    if (flight.kind !== 'active' || flight.pending.slot !== slot) return undefined;
    this.#inFlight = { kind: 'orphaned', id: flight.id };
    return flight.pending;
  }

  /** Detaches the check `slot` has queued without settling it yet. */
  #detachQueued(slot: object): Pending | undefined {
    const queued = this.#queue.get(slot);
    this.#queue.delete(slot);
    return queued;
  }

  #expire(pending: Pending, caller: Caller, ms: number): void {
    pending.callers.delete(caller);
    const queued = this.#queue.get(pending.slot) === pending;
    if (queued && !pending.callers.size) this.#queue.delete(pending.slot);
    caller.reject(new NoAnswer(ms));
  }

  /** Starts the handshake on the first check, so a client that never checks never posts. */
  #greet(): boolean {
    if (this.#conn.kind === 'handshaking' || this.#conn.kind === 'ready') return true;
    if (this.#conn.kind === 'idle') {
      const added: Array<['message' | 'messageerror' | 'error', (event: object) => void]> = [];
      try {
        this.#endpoint.addEventListener('message', this.#onMessage);
        added.push(['message', this.#onMessage]);
        this.#endpoint.addEventListener('messageerror', this.#onMessageError);
        added.push(['messageerror', this.#onMessageError]);
        this.#endpoint.addEventListener('error', this.#onError);
        added.push(['error', this.#onError]);
        this.#endpoint.start?.();
        this.#conn = { kind: 'listening' };
      } catch (error) {
        for (const [type, listener] of added) this.#endpoint.removeEventListener(type, listener);
        this.#fail(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
    }
    this.#conn = { kind: 'handshaking' };
    return this.#post(HELLO);
  }

  #receive(data: unknown): void {
    const ready = readReady(data);
    if (ready) {
      this.#onReady(ready.session);
      return;
    }
    const answer = readAnswer(data, this.#id);
    if (answer && this.#inFlight.kind !== 'idle' && answer.id === this.#inFlight.id) {
      this.#answered(answer.result);
    }
  }

  #onReady(session: string | undefined): void {
    const restarted =
      this.#conn.kind === 'ready' &&
      (session === undefined || this.#conn.session === undefined || session !== this.#conn.session);
    this.#conn = { kind: 'ready', session };
    if (restarted) {
      this.#generation++;
      if (this.#inFlight.kind !== 'idle') {
        const pending = this.#inFlight.kind === 'active' ? this.#inFlight.pending : undefined;
        this.#retireSent(pending);
      }
    }
    this.#pump();
  }

  #retireSent(pending: Pending | undefined): void {
    this.#inFlight = { kind: 'idle' };
    if (pending?.callers.size && !this.#queue.has(pending.slot)) {
      this.#queue.set(pending.slot, pending);
    }
  }

  /** Hands the check that is out its result, keeps issues for its slot, and sends the next. */
  #answered(result: Result): void {
    const flight = this.#inFlight;
    if (flight.kind === 'idle') return;
    this.#inFlight = { kind: 'idle' };
    const ok = !(result instanceof Error);
    const pending = flight.kind === 'active' ? flight.pending : undefined;
    const failedSlot = ok ? undefined : pending?.slot;
    try {
      if (pending) {
        if (ok) {
          this.#results.set(pending.slot, {
            generation: this.#generation,
            document: pending.document,
            issues: result,
          });
        }
        settle(pending, deliver(result));
      }
    } finally {
      this.#pump(failedSlot);
    }
  }

  #pump(skipSlot?: object): void {
    if (this.#conn.kind !== 'ready' || this.#inFlight.kind !== 'idle') return;
    const failures: unknown[] = [];
    const next = this.#takeNextQueued(failures);
    if (next) {
      const id = this.#next++;
      this.#inFlight = { kind: 'active', id, pending: next };
      const { text, filename, config } = next.document;
      if (!this.#post(check({ client: this.#id, id }, text, filename, config))) {
        rethrow(failures, 'lint callers failed');
        return;
      }
    }
    this.#flushServing(failures, skipSlot);
    rethrow(failures, 'lint callers failed');
  }

  #takeNextQueued(failures: unknown[]): Pending | undefined {
    while (this.#queue.size) {
      const [next] = this.#queue.values();
      if (!next) return undefined;
      this.#queue.delete(next.slot);
      const known = this.#results.get(next.slot);
      if (!known || known.generation !== this.#generation || !same(known.document, next.document))
        return next;
      try {
        settle(next, (caller) => caller.resolve(known.issues));
      } catch (error) {
        failures.push(error);
      }
    }
    return undefined;
  }

  // After the send: what these run may ask again, and finds the check out.
  #flushServing(failures: unknown[], skipSlot?: object): void {
    if (skipSlot) this.#serving.delete(skipSlot);
    for (const [slot, run] of Array.from(this.#serving)) {
      if (this.#serving.get(slot) !== run) continue;
      this.#serving.delete(slot);
      try {
        run();
      } catch (error) {
        failures.push(error);
      }
    }
  }

  /** Posts `message`. An endpoint that throws is broken: every caller gets the error. */
  #post(message: LintMessage): boolean {
    try {
      this.#endpoint.postMessage(message);
      return true;
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  /** Fails every in-flight and queued check with `failure`. */
  #fail(failure: Error): void {
    const active = this.#inFlight.kind === 'active' ? this.#inFlight.pending : undefined;
    const failed = [active, ...this.#queue.values()];
    this.#inFlight = { kind: 'idle' };
    this.#queue.clear();
    // The next check tries the handshake again.
    if (this.#conn.kind === 'handshaking') this.#conn = { kind: 'listening' };
    const failures: unknown[] = [];
    for (const pending of failed) {
      if (!pending) continue;
      try {
        settle(pending, (c) => c.reject(failure));
      } catch (error) {
        failures.push(error);
      }
    }
    rethrow(failures, 'lint callers failed');
  }
}

// One client per endpoint, so the sources that share an endpoint share its listener, its handshake
// and its schedule. Keyed weakly: a client lives as long as its endpoint.
const clients = new WeakMap<AbapLintEndpoint, LintClient>();

export function clientOf(endpoint: AbapLintEndpoint): LintClient {
  let client = clients.get(endpoint);
  if (!client) clients.set(endpoint, (client = new LintClient(endpoint)));
  return client;
}
