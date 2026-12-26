// abaplint for @codemirror/lint: abapLinter on the editor's thread, abapWorkerLinter in a worker
// that runs serveAbapLinter. The wire protocol is in lint-protocol.ts, the endpoint's schedule in
// lint-client.ts, and the worker entrypoint in lint-worker.ts; this file holds the editor's side.
import { linter } from '@codemirror/lint';
import { type EditorState, type Extension, StateEffect, type Text } from '@codemirror/state';
import { type EditorView, ViewPlugin } from '@codemirror/view';

import { type AbapLintEndpoint, clientOf, type LintClient, type Slot } from './lint-client.ts';
import { type Abaplint, configJson, issuesOf } from './lint-core.ts';
import type { Issue } from './lint-protocol.ts';

export type { AbapLintEndpoint } from './lint-client.ts';
export { type Abaplint, serveAbapLinter } from './lint-worker.ts';

const DEFAULT_FILENAME = 'zcode.prog.abap';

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

/**
 * A lint source that checks the document with abaplint. Pass it to @codemirror/lint's `linter`:
 * `linter(abapLinter(abaplint))`, with `import * as abaplint from '@abaplint/core'`. It runs on
 * the editor's thread; for large documents use abapWorkerLinter.
 */
export function abapLinter(
  abaplint: Abaplint,
  { filename = DEFAULT_FILENAME, config = {} }: AbapLinterConfig = {},
): (view: { state: EditorState }) => AbapDiagnostic[] {
  const parsed = new abaplint.Config(configJson(abaplint, config));
  return ({ state }) =>
    diagnosticsOf(state.doc, issuesOf(abaplint, state.doc.toString(), filename, parsed));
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
const relint = /*@__PURE__*/ StateEffect.define<null>();

/** abapWorkerLinter's extension in one editor: the slot its checks take in the client's queue. */
class Installed implements Slot {
  readonly #view: EditorView;
  readonly #client: LintClient;
  #destroyed = false;

  constructor(view: EditorView, client: LintClient) {
    this.#view = view;
    this.#client = client;
  }

  /**
   * The diagnostics of the document, checked as `filename` with `config` in `ms` milliseconds at
   * most. The promise goes to @codemirror/lint as it is, and is settled synchronously by the
   * client: a check cancelled when the extension leaves resolves before any later lint run's.
   */
  diagnostics(filename: string, config: string, ms: number): Promise<AbapDiagnostic[]> {
    const { doc } = this.#view.state;
    return new Promise((resolve, reject) => {
      const caller = {
        resolve: (issues: Issue[] | undefined) => resolve(diagnosticsOf(doc, issues ?? [])),
        reject,
      };
      this.#client.request(this, { text: doc.toString(), filename, config }, caller, ms);
    });
  }

  /** Lints again: the editor gets the late answer, kept by the client, or sends its check anew. */
  served(): void {
    if (!this.#destroyed) this.#view.dispatch({ effects: relint.of(null) });
  }

  /** The extension left the editor, or the editor is destroyed: its checks resolve empty now. */
  destroy(): void {
    this.#destroyed = true;
    this.#client.cancel(this);
  }
}

/**
 * Check the document in a worker running serveAbapLinter. Install the returned extension directly.
 * The caller owns the worker or port and is responsible for closing it.
 *
 * Each endpoint runs one check at a time and keeps only the latest pending document per editor.
 * Superseded and cancelled requests resolve with no diagnostics. Removing this extension can
 * therefore clear diagnostics set synchronously during reconfiguration. CodeMirror batches
 * results across linters, so an older batch for an unchanged document can arrive after a newer one.
 *
 * A timeout rejects the request. When the worker replies, queued checks resume and affected
 * editors lint again. Each source reuses its last successful result, including late replies,
 * for consecutive requests for the same document.
 */
export function abapWorkerLinter(
  worker: AbapLintEndpoint,
  { filename = DEFAULT_FILENAME, config = {}, timeout = 60_000 }: AbapWorkerLinterConfig = {},
): Extension {
  const client = clientOf(worker);
  const json = JSON.stringify(config);
  const installed = ViewPlugin.define((view) => new Installed(view, client));
  // The plugin is there whenever the linter beside it is.
  const source = (view: EditorView) =>
    view.plugin(installed)?.diagnostics(filename, json, timeout) ?? [];

  return [
    installed,
    linter(source, {
      needsRefresh: (update) =>
        update.transactions.some((tr) => tr.effects.some((effect) => effect.is(relint))),
    }),
  ];
}
