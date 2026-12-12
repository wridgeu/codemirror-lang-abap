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
  READY,
} from './lint-protocol.ts';

/**
 * What abapWorkerLinter and serveAbapLinter talk through: a Worker, a worker's global scope, a
 * MessagePort or a SharedWorker's `port`. It stays the app's: neither closes it, however many
 * sources use it.
 */
export interface AbapLintEndpoint {
  postMessage(message: LintMessage): void;
  addEventListener(type: 'message' | 'messageerror', listener: (event: object) => void): void;
  removeEventListener(type: 'message' | 'messageerror', listener: (event: object) => void): void;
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
export interface Document {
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

function settle(pending: Pending, done: (caller: Caller) => void): void {
  for (const [caller, timer] of pending.callers) {
    clearTimeout(timer);
    done(caller);
  }
  pending.callers.clear();
}

/** The client of one endpoint. Every source on the endpoint sends its checks through it. */
export class LintClient {
  readonly #endpoint: AbapLintEndpoint;
  // Two clients may share an endpoint (two copies of this module): ids tell their answers apart.
  readonly #id = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  #next = 0;
  #listening = false;
  #greeted = false;
  #ready = false;
  /** The checks to send, each slot's latest, in the order the slots first asked. */
  readonly #queue = new Map<object, Pending>();
  /**
   * The check the worker has and has not answered, held until it answers. Its slot and document go
   * when the slot is cancelled: a worker that never answers keeps no editor alive.
   */
  #sent: { id: number; pending: Pending | undefined } | undefined;
  /**
   * Each slot's last answered check. The same document again gets its result unsent, so a slot
   * the worker served (in time or late) never takes the endpoint again for that document.
   */
  readonly #results = new WeakMap<object, { document: Document; result: Result }>();
  /** What each slot runs once the worker serves again. */
  readonly #serving = new Map<object, () => void>();

  constructor(endpoint: AbapLintEndpoint) {
    this.#endpoint = endpoint;
  }

  /**
   * Checks `document` for `caller` in `ms` milliseconds at most, counted from now. A slot (an
   * editor, say) has one check waiting at most: a newer document replaces the one it waits with,
   * whose callers get undefined, and keeps its place in the queue; the same document again joins.
   * A document the worker answered for the slot last settles at once with that answer.
   */
  request(slot: object, document: Document, caller: Caller, ms: number): void {
    const known = this.#results.get(slot);
    if (known && same(known.document, document)) {
      this.#unqueue(slot);
      deliver(known.result)(caller);
      return;
    }
    let pending = this.#queue.get(slot);
    if (pending && !same(pending.document, document)) {
      settle(pending, (waiting) => waiting.resolve(undefined));
      pending = undefined;
    }
    if (!pending) this.#queue.set(slot, (pending = { slot, document, callers: new Map() }));
    const timer = setTimeout(() => this.#expire(pending, caller, ms), ms);
    pending.callers.set(caller, timer);
    this.#greet();
    this.#pump();
  }

  /** Settles the callers of `slot` with undefined; an answer the worker still sends is dropped. */
  cancel(slot: object): void {
    this.#unqueue(slot);
    this.#serving.delete(slot);
    this.#results.delete(slot);
    const sent = this.#sent;
    if (sent?.pending?.slot !== slot) return;
    settle(sent.pending, (caller) => caller.resolve(undefined));
    sent.pending = undefined;
  }

  /**
   * Runs `then` once the worker is ready for the next check: a late answer, or a late handshake.
   * A slot waits once, for its latest `then`; cancelling the slot drops it.
   */
  whenServing(slot: object, then: () => void): void {
    this.#serving.set(slot, then);
  }

  /** Drops the check `slot` has queued: its callers get undefined. */
  #unqueue(slot: object): void {
    const queued = this.#queue.get(slot);
    this.#queue.delete(slot);
    if (queued) settle(queued, (caller) => caller.resolve(undefined));
  }

  #expire(pending: Pending, caller: Caller, ms: number): void {
    pending.callers.delete(caller);
    const queued = this.#queue.get(pending.slot) === pending;
    if (queued && !pending.callers.size) this.#queue.delete(pending.slot);
    caller.reject(new NoAnswer(ms));
  }

  /** Starts the handshake on the first check, so a client that never checks never posts. */
  #greet(): void {
    if (this.#greeted) return;
    if (!this.#listening) {
      this.#listening = true;
      this.#endpoint.addEventListener('message', (event) => this.#receive(dataOf(event)));
      this.#endpoint.addEventListener('messageerror', () =>
        this.#answered(new Error('the abaplint worker sent a message that could not be read')),
      );
      this.#endpoint.start?.();
    }
    this.#greeted = true;
    this.#post(HELLO);
  }

  #receive(data: unknown): void {
    if (data === READY) {
      this.#ready = true;
      this.#pump();
      return;
    }
    const answer = readAnswer(data, this.#id);
    if (answer && answer.id === this.#sent?.id) this.#answered(answer.result);
  }

  /** Hands the check that is out its result, keeps it for its slot, and sends the next. */
  #answered(result: Result): void {
    const sent = this.#sent;
    if (!sent) return;
    this.#sent = undefined;
    if (sent.pending) {
      this.#results.set(sent.pending.slot, { document: sent.pending.document, result });
      settle(sent.pending, deliver(result));
    }
    this.#pump();
  }

  #pump(): void {
    if (!this.#ready || this.#sent) return;
    const [next] = this.#queue.values();
    if (next) {
      this.#queue.delete(next.slot);
      this.#sent = { id: this.#next++, pending: next };
      const { text, filename, config } = next.document;
      this.#post(check({ client: this.#id, id: this.#sent.id }, text, filename, config));
    }
    // After the send: what these run may ask again, and finds the check out.
    const waiting = [...this.#serving.values()];
    this.#serving.clear();
    for (const run of waiting) run();
  }

  /** Posts `message`. An endpoint that throws is broken: every caller gets the error. */
  #post(message: LintMessage): void {
    try {
      this.#endpoint.postMessage(message);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const failed = [this.#sent?.pending, ...this.#queue.values()];
      this.#sent = undefined;
      this.#queue.clear();
      // The next check tries the handshake again.
      if (!this.#ready) this.#greeted = false;
      for (const pending of failed) if (pending) settle(pending, (c) => c.reject(failure));
    }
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
