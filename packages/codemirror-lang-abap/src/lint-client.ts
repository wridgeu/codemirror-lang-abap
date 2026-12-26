// The editor's side of an endpoint: the handshake, and the schedule of the checks every source on
// the endpoint sends. One check at most is out at a time, held until the worker answers it, while
// every caller settles within its own time limit.
import { kept } from './kept.ts';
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
  /** As in the DOM, a listener added again is still called once. */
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

// The longest delay a timer takes; a longer one would run out at once.
const MAX_DELAY = 0x7fffffff;

/** Where checks come from: an editor, say. It waits for one check at most, its latest. */
export interface Slot {
  /** The worker serves again after a check of this slot got no answer in time. */
  served(): void;
}

/** Who waits for a check. Each is settled exactly once, synchronously, and must not throw. */
export interface Caller {
  /** The issues, or undefined when the check was dropped unchecked (superseded or cancelled). */
  resolve(issues: Issue[] | undefined): void;
  reject(error: Error): void;
}

/** The text and file name to check, and the configuration as JSON. */
interface Document {
  text: string;
  filename: string;
  config: string;
}

/** A check, and the callers that wait for it, each with the timer of its time limit. */
interface Pending {
  readonly slot: Slot;
  readonly document: Document;
  readonly callers: Map<Caller, unknown>;
}

const same = (a: Document, b: Document) =>
  a.text === b.text && a.filename === b.filename && a.config === b.config;

/** The error an endpoint's `error` event reports. */
function errorOf(event: object): Error {
  const { error, message } = event as { error?: unknown; message?: string };
  return error instanceof Error ? error : new Error(message || 'the abaplint worker failed');
}

/** Settles every caller of a check that the client has let go of. */
function settle({ callers }: Pending, done: (caller: Caller) => void): void {
  for (const [caller, timer] of callers) {
    clearTimeout(timer);
    done(caller);
  }
}

/** The client of one endpoint. Every source on the endpoint sends its checks through it. */
export class LintClient {
  readonly #endpoint: AbapLintEndpoint;
  // Two clients may share an endpoint (two copies of this module): ids tell their answers apart.
  readonly #id = String(Math.random());
  #next = 0;
  #state: 'idle' | 'greeting' | 'ready' = 'idle';
  /** What the worker called itself when it was ready last, if it did. */
  #session: string | undefined;
  /** The checks to send, each slot's latest, in the order the slots first asked. */
  readonly #queue = new Map<Slot, Pending>();
  /**
   * The check the worker has not answered yet, held until it does. Its slot may have dropped it
   * since: then it holds nothing of the slot, so a worker that never answers keeps no editor alive.
   */
  #out: { readonly id: number; pending: Pending | undefined } | undefined;
  /**
   * The issues each slot got last, and for what. The same document again gets them unsent, so a
   * slot the worker served (in time or late) never takes the endpoint again for that document.
   * Errors are not kept: another try may succeed.
   */
  #known = new WeakMap<Slot, { document: Document; issues: Issue[] }>();
  /** The slots with a check that got no answer in time, to tell once the worker serves again. */
  readonly #unserved = new Set<Slot>();

  constructor(endpoint: AbapLintEndpoint) {
    this.#endpoint = endpoint;
  }

  /**
   * Checks `document` for `caller` in `ms` milliseconds at most, counted from now. The document
   * the slot waits for already is checked once for both callers; another one takes its place, also
   * in the queue, and its callers get undefined. The document the slot has issues for settles at
   * once.
   */
  request(slot: Slot, document: Document, caller: Caller, ms: number): void {
    this.#unserved.delete(slot);
    const known = this.#known.get(slot);
    if (known && same(known.document, document)) {
      this.#drop(slot);
      caller.resolve(known.issues);
      return;
    }
    const pending = this.#pendingFor(slot, document);
    pending.callers.set(caller, this.#limit(pending, caller, ms));
    if (this.#state === 'idle') this.#greet();
    this.#pump();
  }

  /** Settles the callers of `slot` with undefined; an answer the worker still sends is dropped. */
  cancel(slot: Slot): void {
    this.#unserved.delete(slot);
    this.#drop(slot);
  }

  /** The check `slot` waits for: it is out or in the queue, never both. */
  #pendingOf(slot: Slot): Pending | undefined {
    const out = this.#out?.pending;
    return out?.slot === slot ? out : this.#queue.get(slot);
  }

  /** The check of `document` for `slot`: the one it waits for, or a new one in its place. */
  #pendingFor(slot: Slot, document: Document): Pending {
    const waiting = this.#pendingOf(slot);
    if (waiting && same(waiting.document, document)) return waiting;
    const pending: Pending = { slot, document, callers: new Map() };
    this.#queue.set(slot, pending);
    this.#supersede(waiting);
    return pending;
  }

  /** Lets go of the check `slot` waits for. */
  #drop(slot: Slot): void {
    const waiting = this.#pendingOf(slot);
    this.#queue.delete(slot);
    this.#supersede(waiting);
  }

  /**
   * Settles the callers of a check nobody wants any more. If it is out, the worker still has to
   * answer it before the next one goes.
   */
  #supersede(pending: Pending | undefined): void {
    if (!pending) return;
    if (this.#out?.pending === pending) this.#out.pending = undefined;
    settle(pending, (caller) => caller.resolve(undefined));
  }

  /** Starts the time limit of `caller`: its timer. */
  #limit(pending: Pending, caller: Caller, ms: number): unknown {
    const { slot, callers } = pending;
    const expire = () => {
      callers.delete(caller);
      // Nothing is sent that nobody waits for. A check that is out stays there, and its slot has
      // none in the queue.
      if (callers.size === 0) this.#queue.delete(slot);
      this.#unserved.add(slot);
      caller.reject(new Error(`the abaplint worker gave no answer in ${ms} ms`));
    };
    const delay = Number.isFinite(ms) ? Math.max(0, Math.min(ms, MAX_DELAY)) : MAX_DELAY;
    return setTimeout(expire, delay);
  }

  /** Starts the handshake: on the first check, so a client that never checks never posts. */
  #greet(): void {
    this.#state = 'greeting';
    try {
      this.#endpoint.addEventListener('message', this.#onMessage);
      this.#endpoint.addEventListener('messageerror', this.#onMessageError);
      this.#endpoint.addEventListener('error', this.#onError);
      this.#endpoint.start?.();
    } catch (error) {
      this.#endpoint.removeEventListener('message', this.#onMessage);
      this.#endpoint.removeEventListener('messageerror', this.#onMessageError);
      this.#endpoint.removeEventListener('error', this.#onError);
      this.#fail(error);
      return;
    }
    this.#post(HELLO);
  }

  readonly #onMessage = (event: object): void => {
    const data = dataOf(event);
    const ready = readReady(data);
    const answer = readAnswer(data, this.#id);
    if (ready) this.#onReady(ready.session);
    else if (answer && answer.id === this.#out?.id) this.#onAnswer(answer.result);
  };

  /** What could not be read was the worker's READY, or its answer to the check that is out. */
  readonly #onMessageError = (): void => {
    const error = new Error('the abaplint worker sent a message that could not be read');
    if (this.#state === 'greeting') this.#fail(error);
    else this.#onAnswer(error);
  };

  readonly #onError = (event: object): void => this.#fail(errorOf(event));

  #onReady(session: string | undefined): void {
    // A worker says READY when it starts and again on each HELLO. Another session, or one without
    // a name, may be another worker: it has not got the check that is out, and may find other
    // issues.
    if (session === undefined || session !== this.#session) {
      this.#known = new WeakMap();
      const lost = this.#out?.pending;
      this.#out = undefined;
      if (lost?.callers.size) this.#queue.set(lost.slot, lost);
    }
    this.#session = session;
    this.#state = 'ready';
    this.#notifyUnserved();
    this.#pump();
  }

  /** Hands the check that is out its result, and sends the next. */
  #onAnswer(result: Issue[] | Error): void {
    const pending = this.#out?.pending;
    this.#out = undefined;
    if (pending) this.#deliver(pending, result);
    this.#notifyUnserved();
    this.#pump();
  }

  #deliver(pending: Pending, result: Issue[] | Error): void {
    const { slot, document } = pending;
    if (result instanceof Error) {
      // A slot that got no answer in time is not told to ask again: the worker would fail on the
      // same document again, too late again, and so on for ever.
      this.#unserved.delete(slot);
      settle(pending, (caller) => caller.reject(result));
    } else {
      this.#known.set(slot, { document, issues: result });
      if (pending.callers.size > 0) this.#unserved.delete(slot);
      settle(pending, (caller) => caller.resolve(result));
    }
  }

  /** Tells slots that timed out earlier that the worker has answered again. */
  #notifyUnserved(): void {
    if (this.#state !== 'ready' || this.#out) return;
    // In jobs of their own: what a slot does then, or throws, stays out of the schedule here.
    for (const slot of this.#unserved) void Promise.resolve().then(() => slot.served());
    this.#unserved.clear();
  }

  /** Once the worker is free: sends the next check. */
  #pump(): void {
    if (this.#state !== 'ready' || this.#out) return;
    const [next] = this.#queue.values();
    if (!next) return;
    this.#queue.delete(next.slot);
    this.#out = { id: this.#next++, pending: next };
    const { text, filename, config } = next.document;
    this.#post(check({ client: this.#id, id: this.#out.id }, text, filename, config));
  }

  #post(message: LintMessage): void {
    try {
      this.#endpoint.postMessage(message);
    } catch (error) {
      this.#fail(error);
    }
  }

  /** Rejects every check, out or in the queue: the endpoint is broken, or the worker is. */
  #fail(reason: unknown): void {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    const failed = [...this.#queue.values()];
    if (this.#out?.pending) failed.push(this.#out.pending);
    this.#queue.clear();
    this.#out = undefined;
    // The next check tries the handshake again.
    if (this.#state === 'greeting') this.#state = 'idle';
    for (const pending of failed) settle(pending, (caller) => caller.reject(error));
  }
}

// One client per endpoint, so the sources that share an endpoint share its listener, its handshake
// and its schedule. Keyed weakly: a client lives as long as its endpoint.
const clients = new WeakMap<AbapLintEndpoint, LintClient>();

export const clientOf = (endpoint: AbapLintEndpoint): LintClient =>
  kept(clients, endpoint, () => new LintClient(endpoint));
