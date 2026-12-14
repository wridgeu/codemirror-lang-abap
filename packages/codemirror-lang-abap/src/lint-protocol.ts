// The messages abapWorkerLinter and serveAbapLinter exchange, and their runtime checks: whatever
// arrives on an endpoint is untrusted until a guard below has accepted it.

/** An abaplint issue as plain data, which a worker can post: 1-based rows and columns. */
export interface Issue {
  key: string;
  message: string;
  severity: Severity;
  start: [number, number];
  end: [number, number];
}

/** The severities abaplint gives an issue. */
export const SEVERITIES = ['Error', 'Warning', 'Info'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Whether `value` is a recognized abaplint issue severity. */
export const isSeverity = (value: unknown): value is Severity =>
  (SEVERITIES as readonly unknown[]).includes(value);

// The handshake. A worker drops what arrives before it listens (a module worker still loading
// abaplint, say), so the editor sends checks only once the worker said READY: the worker says it
// when it starts serving and again on each HELLO, so the editor hears it whichever comes first.
export const HELLO = 'abap-lint:hello';
const READY = 'abap-lint:ready';
const CHECK = 'abap-lint:check';
const ANSWER = 'abap-lint:answer';

/**
 * Who sent a check, and its number. `client` tells apart the editor-side clients on one endpoint
 * (for example, two separate bundles, each with its own numbering): every worker message reaches
 * them all, and each takes only the answers to its own checks.
 */
interface Address {
  client: string;
  id: number;
}

/** A check: the document's text, read as `filename` with the abaplint configuration `config`. */
export interface Check extends Address {
  type: typeof CHECK;
  text: string;
  filename: string;
  /** The configuration as JSON: what crosses the endpoint is a string, never the caller's object. */
  config: string;
}

/** The answer to a check: the issues abaplint found, or the message of the error it threw. */
export type Answer = Address & { type: typeof ANSWER } & ({ issues: Issue[] } | { error: string });

/** Worker readiness announcement, carrying a per-worker `session` ID to detect restarts. */
interface ReadyMessage {
  type: typeof READY;
  session: string;
}

/** Every message of the protocol. */
export type LintMessage = typeof HELLO | typeof READY | ReadyMessage | Check | Answer;

export const ready = (session: string): ReadyMessage => ({ type: READY, session });

export const check = (address: Address, text: string, filename: string, config: string): Check => ({
  type: CHECK,
  ...address,
  text,
  filename,
  config,
});

export const answer = (address: Address, result: { issues: Issue[] } | { error: string }) =>
  ({ type: ANSWER, client: address.client, id: address.id, ...result }) as Answer;

/** The data of a message event. */
export const dataOf = (event: object): unknown => (event as { data?: unknown }).data;

type Fields = Record<string, unknown>;

const isObject = (data: unknown): data is Fields => typeof data === 'object' && data !== null;

// Indices are checked one by one, and lists with for...of: every and friends skip the holes of a
// sparse array, which CodeMirror would then read as diagnostics.
const isPosition = (value: unknown): value is [number, number] =>
  Array.isArray(value) &&
  value.length === 2 &&
  Number.isSafeInteger(value[0]) &&
  Number.isSafeInteger(value[1]);

function isIssue(value: unknown): value is Issue {
  if (!isObject(value)) return false;
  const { key, message, severity, start, end } = value;
  return (
    typeof key === 'string' &&
    typeof message === 'string' &&
    isSeverity(severity) &&
    isPosition(start) &&
    isPosition(end)
  );
}

function isIssues(value: unknown): value is Issue[] {
  if (!Array.isArray(value)) return false;
  for (const issue of value) if (!isIssue(issue)) return false;
  return true;
}

/** The address of `data` when it is a message of `type` with a well-formed one. */
function addressOf(data: unknown, type: string): (Fields & Address) | undefined {
  if (!isObject(data) || data['type'] !== type) return undefined;
  const { client, id } = data;
  if (typeof client !== 'string' || !Number.isSafeInteger(id) || (id as number) < 0) return;
  return data as Fields & Address;
}

/**
 * Parses a readiness announcement: either a `{ type: READY, session }` object from `serveAbapLinter`
 * or a bare `READY` string from a custom endpoint.
 */
export function readReady(data: unknown): { session: string | undefined } | undefined {
  if (data === READY) return { session: undefined };
  if (isObject(data) && data['type'] === READY && typeof data['session'] === 'string') {
    return { session: data['session'] };
  }
  return undefined;
}

/**
 * What a worker makes of `data`: a check, a malformed check it can still answer (its address is
 * sound), or nothing of the protocol.
 */
export function readCheck(
  data: unknown,
): { ok: true; check: Check } | { ok: false; malformed: Address } | undefined {
  const address = addressOf(data, CHECK);
  if (!address) return undefined;
  const { text, filename, config } = address;
  return typeof text === 'string' && typeof filename === 'string' && typeof config === 'string'
    ? {
        ok: true,
        check: {
          type: CHECK,
          client: address.client,
          id: address.id,
          text,
          filename,
          config,
        },
      }
    : { ok: false, malformed: { client: address.client, id: address.id } };
}

/**
 * What a client makes of `data`, when it answers a check of `client`: the answer, or an error that
 * says why it is malformed. Anything else (another client's answer, a handshake) is undefined.
 */
export function readAnswer(
  data: unknown,
  client: string,
): { id: number; result: Issue[] | Error } | undefined {
  const address = addressOf(data, ANSWER);
  if (address?.client !== client) return undefined;
  const { id, issues, error } = address;
  if (typeof error === 'string') return { id, result: new Error(error) };
  if (isIssues(issues)) return { id, result: issues };
  return { id, result: new Error('the abaplint worker sent a malformed answer') };
}
