import type { EditorState, Text } from '@codemirror/state';

// The parts of @abaplint/core the linter uses. The caller passes the module in (as
// @codemirror/lang-javascript's esLint takes eslint), so it is no dependency of this package.

/** A position in an abaplint issue: 1-based row and column. */
interface AbaplintPosition {
  getRow(): number;
  getCol(): number;
}

/** An abaplint issue. */
interface AbaplintIssue {
  getKey(): string;
  getMessage(): string;
  getSeverity(): string;
  getStart(): AbaplintPosition;
  getEnd(): AbaplintPosition;
}

/** The `@abaplint/core` module, or any object with the same Registry, MemoryFile and Config. */
export interface Abaplint {
  Registry: new (config: never) => {
    addFile(file: never): unknown;
    parse(): unknown;
    findIssues(): readonly AbaplintIssue[];
  };
  MemoryFile: new (filename: string, raw: string) => unknown;
  Config: (new (json: string) => unknown) & { getDefault(): { get(): object } };
}

/** Options of abapLinter. */
export interface AbapLinterConfig {
  /**
   * The file name abaplint reads the document as; it gives the object type and name. Default
   * `zcode.prog.abap` (a program). A global class needs its own, such as `zcl_demo.clas.abap`.
   */
  filename?: string;
  /**
   * abaplint configuration (`abaplint.json` contents). Its top-level keys replace those of
   * abaplint's default configuration, so `{ rules: { ... } }` alone picks the rules.
   */
  config?: object;
}

/** A diagnostic as @codemirror/lint takes it. */
export interface AbapDiagnostic {
  from: number;
  to: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
  /** `abaplint:` and the rule key, such as `abaplint:keyword_case`. */
  source: string;
}

const SEVERITY = { Error: 'error', Warning: 'warning', Info: 'info' } as const;

/** An abaplint issue as plain data, which a worker can post: 1-based rows and columns. */
interface Issue {
  key: string;
  message: string;
  severity: string;
  start: [number, number];
  end: [number, number];
}

/** The issues abaplint finds in `text`, read as `filename` with the configuration `json`. */
function issuesOf(abaplint: Abaplint, text: string, filename: string, json: string): Issue[] {
  const registry = new abaplint.Registry(new abaplint.Config(json) as never);
  registry.addFile(new abaplint.MemoryFile(filename, text) as never);
  registry.parse();
  return registry.findIssues().map((issue) => ({
    key: issue.getKey(),
    message: issue.getMessage(),
    severity: issue.getSeverity(),
    start: [issue.getStart().getRow(), issue.getStart().getCol()],
    end: [issue.getEnd().getRow(), issue.getEnd().getCol()],
  }));
}

/** The document offset of an abaplint row and column, kept inside the document. */
function offset(doc: Text, [row, col]: [number, number]): number {
  const line = doc.line(Math.min(Math.max(row, 1), doc.lines));
  return Math.min(line.from + Math.max(col - 1, 0), line.to);
}

function diagnosticsOf(doc: Text, issues: readonly Issue[]): AbapDiagnostic[] {
  return issues.map((issue) => {
    const from = offset(doc, issue.start);
    return {
      from,
      to: Math.max(from, offset(doc, issue.end)),
      severity: SEVERITY[issue.severity as keyof typeof SEVERITY] ?? 'error',
      message: issue.message,
      source: `abaplint:${issue.key}`,
    };
  });
}

/** The abaplint configuration of `config` over abaplint's defaults, as JSON. */
const configJson = (abaplint: Abaplint, config: object) =>
  JSON.stringify({ ...abaplint.Config.getDefault().get(), ...config });

/**
 * A lint source that checks the document with abaplint. Pass it to @codemirror/lint's `linter`:
 * `linter(abapLinter(abaplint))`, with `import * as abaplint from '@abaplint/core'`. It runs on
 * the editor's thread; for large documents use abapWorkerLinter.
 */
export function abapLinter(
  abaplint: Abaplint,
  { filename = 'zcode.prog.abap', config = {} }: AbapLinterConfig = {},
): (view: { state: EditorState }) => AbapDiagnostic[] {
  const json = configJson(abaplint, config);
  return ({ state }) =>
    diagnosticsOf(state.doc, issuesOf(abaplint, state.doc.toString(), filename, json));
}

/**
 * What abapWorkerLinter and serveAbapLinter talk through: a Worker, a worker's global scope or a
 * MessagePort. It stays the app's: neither closes it, however many sources use it.
 */
export interface AbapLintEndpoint {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: object) => void): void;
  removeEventListener(type: 'message', listener: (event: object) => void): void;
  /** Starts a MessagePort's messages. */
  start?(): void;
}

// The handshake. A worker drops what arrives before it listens (a module worker still loading
// abaplint, say), so the editor sends checks only once the worker said READY: the worker says it
// when it starts serving and again on each HELLO, so the editor hears it whichever comes first.
const HELLO = 'abap-lint:hello';
const READY = 'abap-lint:ready';
const CHECK = 'abap-lint:check';
const ANSWER = 'abap-lint:answer';

/** A check the editor sends: the document's text, read as `filename` with `config`. */
interface Check {
  type: typeof CHECK;
  id: number;
  text: string;
  filename: string;
  config: object;
}

/** The worker's answer to the check `id`: its issues, or the message of the error it threw. */
interface Answer {
  type: typeof ANSWER;
  id: number;
  issues?: Issue[];
  error?: string;
}

/** The data of a message event. */
const dataOf = (event: object): unknown => (event as { data?: unknown }).data;

const isMessage = <T extends Check | Answer>(data: unknown, type: T['type']): data is T =>
  (data as { type?: unknown } | null)?.type === type;

function answerOf(abaplint: Abaplint, { id, text, filename, config }: Check): Answer {
  try {
    return {
      type: ANSWER,
      id,
      issues: issuesOf(abaplint, text, filename, configJson(abaplint, config)),
    };
  } catch (error) {
    return { type: ANSWER, id, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Serves abapWorkerLinter's checks with abaplint, in a worker: a module worker that runs
 * `serveAbapLinter(abaplint)` with `import * as abaplint from '@abaplint/core'`. `endpoint` is
 * the worker's global scope unless given (a MessagePort, say).
 */
export function serveAbapLinter(
  abaplint: Abaplint,
  endpoint: AbapLintEndpoint = globalThis as unknown as AbapLintEndpoint,
): void {
  endpoint.addEventListener('message', (event) => {
    const data = dataOf(event);
    if (data === HELLO) endpoint.postMessage(READY);
    else if (isMessage<Check>(data, CHECK)) endpoint.postMessage(answerOf(abaplint, data));
  });
  endpoint.start?.();
  endpoint.postMessage(READY);
}

/** Settles once `worker` serves, which it tells with READY. */
function served(worker: AbapLintEndpoint): Promise<void> {
  return new Promise((resolve) => {
    const listener = (event: object) => {
      if (dataOf(event) !== READY) return;
      worker.removeEventListener('message', listener);
      resolve();
    };
    worker.addEventListener('message', listener);
    worker.start?.();
    worker.postMessage(HELLO);
  });
}

/** Sends checks to a worker and hands each its answer. */
type Client = (text: string, filename: string, config: object) => Promise<Issue[]>;

// One client per endpoint, so the sources that share an endpoint share its listener and its
// handshake. Keyed weakly: a client lives as long as its endpoint.
const clients = new WeakMap<AbapLintEndpoint, Client>();

function clientOf(worker: AbapLintEndpoint): Client {
  const known = clients.get(worker);
  if (known) return known;
  const waiting = new Map<number, (answer: Answer) => void>();
  worker.addEventListener('message', (event) => {
    const data = dataOf(event);
    if (!isMessage<Answer>(data, ANSWER)) return;
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
  });
  const ready = served(worker);
  let next = 0;
  const client: Client = async (text, filename, config) => {
    await ready;
    const id = next++;
    const { issues = [], error } = await new Promise<Answer>((resolve) => {
      waiting.set(id, resolve);
      worker.postMessage({ type: CHECK, id, text, filename, config } satisfies Check);
    });
    if (error !== undefined) throw new Error(error);
    return issues;
  };
  clients.set(worker, client);
  return client;
}

// The sources each editor called in its latest lint run. @codemirror/lint calls all of an editor's
// sources with one state, and the state decides which sources there are, so the calls with one
// state make up a run.
const latestRuns = new WeakMap<object, { state: EditorState; sources: Set<object> }>();

/** Counts `source` in the lint run of `view`'s current state. */
function joinRun(view: { state: EditorState }, source: object): void {
  let run = latestRuns.get(view);
  if (run?.state !== view.state)
    latestRuns.set(view, (run = { state: view.state, sources: new Set() }));
  run.sources.add(source);
}

/** Options of abapWorkerLinter: those of abapLinter, and how long a check may take. */
export interface AbapWorkerLinterConfig extends AbapLinterConfig {
  /**
   * Milliseconds the worker may take for one check before it is given up (rejected), so the
   * editor does not wait on a worker that died or was terminated. Later checks are not sent
   * before the worker answers: each editor's last waits, and goes out once a late worker answers.
   * Default 60 000.
   */
  timeout?: number;
}

/**
 * A lint source that checks the document with abaplint in a worker that runs serveAbapLinter, so
 * the editor does not wait: `linter(abapWorkerLinter(new Worker(url, { type: 'module' })))`. One
 * check runs at a time, also when editors share the source; of the documents an editor sends
 * meanwhile only its last is checked next (the others get no diagnostics, which @codemirror/lint
 * drops for a changed document anyway). Editors take turns in the order they asked. Sources may
 * share a worker, which stays the caller's to terminate.
 */
export function abapWorkerLinter(
  worker: AbapLintEndpoint,
  { filename = 'zcode.prog.abap', config = {}, timeout = 60_000 }: AbapWorkerLinterConfig = {},
): (view: { state: EditorState }) => Promise<AbapDiagnostic[]> {
  const check = clientOf(worker);
  // Replacing a pending check keeps its editor's place in the queue.
  type Turn = 'run' | 'superseded';
  const waiting = new Map<object, (turn: Turn) => void>();
  let busy = false;

  function handOn() {
    const [first] = waiting;
    if (!first) {
      busy = false;
      return;
    }
    const [editor, resume] = first;
    waiting.delete(editor);
    resume('run');
  }

  const source = async (view: { state: EditorState }): Promise<AbapDiagnostic[]> => {
    // Capture the immutable document before waiting. The view may advance before its turn.
    const { doc } = view.state;
    joinRun(view, source);
    if (busy) {
      const turn = await new Promise<Turn>((resume) => {
        waiting.get(view)?.('superseded');
        waiting.set(view, resume);
      });
      if (turn === 'superseded') return [];
    }
    busy = true;
    // The next check goes out once the worker answers this one, also when that is after the
    // timeout: so one request at most is out (a dead worker gets no pile of them), and the editors
    // that asked meanwhile are checked as soon as a late worker answers.
    const answer = check(doc.toString(), filename, config);
    answer.then(handOn, handOn);
    try {
      return diagnosticsOf(doc, await withTimeout(answer, timeout));
    } finally {
      // An editor that has since run without this source (a Compartment swapped in a new one)
      // gets nothing from it: @codemirror/lint would put this answer over the new source's.
      if (!latestRuns.get(view)?.sources.has(source)) await new Promise(() => {});
    }
  };
  return source;
}

// The timers browsers, workers and Node share: the package compiles against the ES library only.
declare function setTimeout(run: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;

/** `promise`, or a rejection when it has not settled after `ms` milliseconds. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: unknown;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`the abaplint worker gave no answer in ${ms} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}
