// abaplint for @codemirror/lint: abapLinter on the editor's thread, abapWorkerLinter in a worker
// that runs serveAbapLinter. The wire protocol is in lint-protocol.ts, the endpoint's schedule in
// lint-client.ts; this file holds the abaplint calls and the editor's side of the lifecycle.
import { linter } from '@codemirror/lint';
import { type EditorState, type Extension, StateEffect, type Text } from '@codemirror/state';
import { type EditorView, ViewPlugin } from '@codemirror/view';

import {
  type AbapLintEndpoint,
  type Caller,
  clientOf,
  type LintClient,
  NoAnswer,
} from './lint-client.ts';
import {
  answer,
  type Answer,
  dataOf,
  HELLO,
  type Issue,
  readCheck,
  READY,
  type Severity,
} from './lint-protocol.ts';

export type { AbapLintEndpoint } from './lint-client.ts';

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

/** A JSON value: what an abaplint configuration is made of, and what can reach a worker. */
export type AbapLintJson =
  | string
  | number
  | boolean
  | null
  | readonly AbapLintJson[]
  | { readonly [key: string]: AbapLintJson };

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
  config?: { readonly [key: string]: AbapLintJson };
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

/** abaplint's severity of an issue; one it does not name is an error. */
const severityOf = (severity: string): Severity =>
  Object.hasOwn(SEVERITY, severity) ? (severity as Severity) : 'Error';

/** The issues abaplint finds in `text`, read as `filename` with the configuration `json`. */
function issuesOf(abaplint: Abaplint, text: string, filename: string, json: string): Issue[] {
  const registry = new abaplint.Registry(new abaplint.Config(json) as never);
  registry.addFile(new abaplint.MemoryFile(filename, text) as never);
  registry.parse();
  return registry.findIssues().map((issue) => ({
    key: issue.getKey(),
    message: issue.getMessage(),
    severity: severityOf(issue.getSeverity()),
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
      severity: SEVERITY[issue.severity],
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

/** The configuration a check carries, over abaplint's defaults; it throws unless an object. */
function configOf(abaplint: Abaplint, json: string): string {
  const config: unknown = JSON.parse(json);
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new TypeError('the abaplint configuration is no JSON object');
  }
  return configJson(abaplint, config);
}

/** The answer to the message `data`, when it is a check. */
function answerTo(abaplint: Abaplint, data: unknown): Answer | undefined {
  const received = readCheck(data);
  if (!received) return undefined;
  if ('malformed' in received) return answer(received.malformed, { error: 'malformed check' });
  const { text, filename, config } = received;
  try {
    return answer(received, {
      issues: issuesOf(abaplint, text, filename, configOf(abaplint, config)),
    });
  } catch (error) {
    return answer(received, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Serves abapWorkerLinter's checks with abaplint, in a worker: a module worker that runs
 * `serveAbapLinter(abaplint)` with `import * as abaplint from '@abaplint/core'`. `endpoint` is
 * the worker's global scope unless given: a MessagePort, say, or in a SharedWorker each connected
 * port (`onconnect = (event) => serveAbapLinter(abaplint, event.ports[0])`). Messages that are not
 * checks are ignored; a malformed check gets an error answer.
 */
export function serveAbapLinter(
  abaplint: Abaplint,
  endpoint: AbapLintEndpoint = globalThis as unknown as AbapLintEndpoint,
): void {
  endpoint.addEventListener('message', (event) => {
    const data = dataOf(event);
    const reply = data === HELLO ? READY : answerTo(abaplint, data);
    if (reply) endpoint.postMessage(reply);
  });
  endpoint.start?.();
  endpoint.postMessage(READY);
}

/** Options of abapWorkerLinter: those of abapLinter, and how long a check may take. */
export interface AbapWorkerLinterConfig extends AbapLinterConfig {
  /**
   * Milliseconds a check may take, counted from the lint run that asks for it (waiting for its
   * turn included), before it is rejected. Default 60 000.
   */
  timeout?: number;
}

/** Asks the editor's linters to run again: a worker that missed checks serves again. */
const relint = StateEffect.define<null>();

/** abapWorkerLinter's extension in one editor: the slot its checks take in the client's queue. */
class Installed {
  readonly #view: EditorView;
  readonly #client: LintClient;

  constructor(view: EditorView, client: LintClient) {
    this.#view = view;
    this.#client = client;
  }

  /**
   * Lints the editor again once the worker serves, after a check timed out: it gets the late
   * answer, kept by the client, or sends the check it missed.
   */
  missed(): void {
    this.#client.whenServing(this, () => this.#view.dispatch({ effects: relint.of(null) }));
  }

  /** The extension left the editor, or the editor is destroyed: its checks resolve empty now. */
  destroy(): void {
    this.#client.cancel(this);
  }
}

/**
 * A @codemirror/lint linter that checks the document with abaplint in a worker that runs
 * serveAbapLinter, so the editor does not wait: `abapWorkerLinter(new Worker(url, { type:
 * 'module' }))` is the extension, `linter` included.
 *
 * The sources on one endpoint (a Worker, MessagePort or SharedWorker's `port`) send one check at a
 * time; of the documents an editor sends meanwhile only its last is checked next, and the others
 * resolve with no diagnostics (their document changed, so @codemirror/lint drops them). Every
 * check settles: it is rejected after `timeout`, and a check still waiting when the extension
 * leaves an editor (a Compartment reconfigured, the view destroyed) resolves with no diagnostics
 * at once, so it can never show over its successor's. An answer that came before stays with the
 * lint run that asked: @codemirror/lint shows a run's results once all its sources settled, or 200
 * ms after the last that did, checking only that the document is unchanged. So while a sibling
 * source of that run is still pending, or after one failed, the old run's results can replace
 * newer ones; once all of them settled, they cannot. After a timeout the next check goes out once
 * the worker answers, and the editors whose checks timed out lint again then. A document the worker
 * answered for a source is not sent again for it: its answer, in time or late, is kept, so each
 * source gets its turn and a worker slower than `timeout` checks each document once. The endpoint
 * stays the caller's: nothing here closes or terminates it.
 */
export function abapWorkerLinter(
  worker: AbapLintEndpoint,
  { filename = 'zcode.prog.abap', config = {}, timeout = 60_000 }: AbapWorkerLinterConfig = {},
): Extension {
  const client = clientOf(worker);
  const json = JSON.stringify(config);
  const installed = ViewPlugin.define((view) => new Installed(view, client));

  // The promise goes to @codemirror/lint as it is, and is settled synchronously by the client: a
  // check cancelled when the extension leaves resolves before any later lint run's.
  const source = (view: EditorView) =>
    new Promise<AbapDiagnostic[]>((resolve, reject) => {
      const slot = view.plugin(installed);
      if (!slot) {
        resolve([]);
        return;
      }
      const { doc } = view.state;
      const caller: Caller = {
        resolve: (issues) => resolve(issues ? diagnosticsOf(doc, issues) : []),
        reject: (error) => {
          if (error instanceof NoAnswer) slot.missed();
          reject(error);
        },
      };
      client.request(slot, { text: doc.toString(), filename, config: json }, caller, timeout);
    });

  return [
    installed,
    linter(source, {
      needsRefresh: (update) =>
        update.transactions.some((tr) => tr.effects.some((effect) => effect.is(relint))),
    }),
  ];
}
