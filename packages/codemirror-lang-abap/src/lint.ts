import type { EditorState, Text } from '@codemirror/state';
import { type Endpoint, expose, wrap } from 'comlink';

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

/** What a lint worker offers through Comlink. */
interface LintService {
  issues(text: string, filename: string, config: object): Issue[];
}

/**
 * Serves abapWorkerLinter's checks with abaplint, in a worker: a module worker that runs
 * `serveAbapLinter(abaplint)` with `import * as abaplint from '@abaplint/core'`. `endpoint` is
 * the worker's global scope unless given (a MessagePort, say).
 */
export function serveAbapLinter(abaplint: Abaplint, endpoint?: Endpoint): void {
  const service: LintService = {
    issues: (text, filename, config) =>
      issuesOf(abaplint, text, filename, configJson(abaplint, config)),
  };
  expose(service, endpoint);
}

/** Options of abapWorkerLinter: those of abapLinter, and how long a check may take. */
export interface AbapWorkerLinterConfig extends AbapLinterConfig {
  /**
   * Milliseconds the worker may take for one check before it is given up (rejected), so a worker
   * that died or was terminated does not hold up the checks after it. Default 60 000.
   */
  timeout?: number;
}

/**
 * A lint source that checks the document with abaplint in a worker that runs serveAbapLinter, so
 * the editor does not wait: `linter(abapWorkerLinter(new Worker(url, { type: 'module' })))`. One
 * check runs at a time, also when editors share the source; of the documents an editor sends
 * meanwhile only its last is checked next (the others get no diagnostics, which @codemirror/lint
 * drops for a changed document anyway). Editors take turns in the order they asked.
 */
export function abapWorkerLinter(
  worker: Endpoint,
  { filename = 'zcode.prog.abap', config = {}, timeout = 60_000 }: AbapWorkerLinterConfig = {},
): (view: { state: EditorState }) => Promise<AbapDiagnostic[]> {
  const service = wrap<LintService>(worker);
  // Whether a check runs; it hands this on to the document waiting first, if any.
  let busy = false;
  // By editor, the document waiting for the running check to end: settled with true when a later
  // one of the same editor replaces it, with false when it is its turn. Replacing keeps the turn.
  const waiting = new Map<object, (skipped: boolean) => void>();
  const handOn = () => {
    const [first] = waiting;
    if (!first) {
      busy = false;
      return;
    }
    waiting.delete(first[0]);
    first[1](false);
  };
  return async (view) => {
    if (busy) {
      const skipped = await new Promise<boolean>((settle) => {
        waiting.get(view)?.(true);
        waiting.set(view, settle);
      });
      if (skipped) return [];
    }
    busy = true;
    const { doc } = view.state;
    try {
      return diagnosticsOf(
        doc,
        await withTimeout(service.issues(doc.toString(), filename, config), timeout),
      );
    } finally {
      handOn();
    }
  };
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
