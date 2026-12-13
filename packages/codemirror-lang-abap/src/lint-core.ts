// Internal abaplint glue shared by lint.ts and lint-worker.ts, with no @codemirror/* imports.
import type { Issue, Severity } from './lint-protocol.ts';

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

const SEVERITIES: readonly string[] = ['Error', 'Warning', 'Info'] satisfies Severity[];

/** abaplint's severity of an issue; one it does not name is an error. */
const severityOf = (severity: string): Severity =>
  SEVERITIES.includes(severity) ? (severity as Severity) : 'Error';

/** The abaplint configuration of `config` over abaplint's defaults, as JSON. */
export const configJson = (abaplint: Abaplint, config: object): string =>
  JSON.stringify({ ...abaplint.Config.getDefault().get(), ...config });

/** The configuration a check carries, over abaplint's defaults; it throws unless an object. */
export function configOf(abaplint: Abaplint, json: string): unknown {
  const config: unknown = JSON.parse(json);
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new TypeError('the abaplint configuration is no JSON object');
  }
  return new abaplint.Config(configJson(abaplint, config));
}

/** The issues abaplint finds in `text`, read as `filename` with the configuration `config`. */
export function issuesOf(
  abaplint: Abaplint,
  text: string,
  filename: string,
  config: unknown,
): Issue[] {
  const registry = new abaplint.Registry(config as never);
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
