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

/** The document offset of an abaplint position, kept inside the document. */
function offset(doc: Text, pos: AbaplintPosition): number {
  const line = doc.line(Math.min(Math.max(pos.getRow(), 1), doc.lines));
  return Math.min(line.from + Math.max(pos.getCol() - 1, 0), line.to);
}

/**
 * A lint source that checks the document with abaplint. Pass it to @codemirror/lint's `linter`:
 * `linter(abapLinter(abaplint))`, with `import * as abaplint from '@abaplint/core'`.
 */
export function abapLinter(
  abaplint: Abaplint,
  { filename = 'zcode.prog.abap', config = {} }: AbapLinterConfig = {},
): (view: { state: EditorState }) => AbapDiagnostic[] {
  const json = JSON.stringify({ ...abaplint.Config.getDefault().get(), ...config });
  return ({ state }) => {
    const registry = new abaplint.Registry(new abaplint.Config(json) as never);
    registry.addFile(new abaplint.MemoryFile(filename, state.doc.toString()) as never);
    registry.parse();
    return registry.findIssues().map((issue) => {
      const from = offset(state.doc, issue.getStart());
      return {
        from,
        to: Math.max(from, offset(state.doc, issue.getEnd())),
        severity: SEVERITY[issue.getSeverity() as keyof typeof SEVERITY] ?? 'error',
        message: issue.getMessage(),
        source: `abaplint:${issue.getKey()}`,
      };
    });
  };
}
