// The worker side of abapWorkerLinter: runs abaplint behind serveAbapLinter with no @codemirror/*
// imports, so worker bundles stay small and do not pull in editor code.
import type { AbapLintEndpoint } from './lint-client.ts';
import { type Abaplint, configOf, issuesOf } from './lint-core.ts';
import { answer, type Answer, dataOf, HELLO, readCheck, ready } from './lint-protocol.ts';

export type { AbapLintEndpoint } from './lint-client.ts';
export type { Abaplint } from './lint-core.ts';

const MAX_CONFIG_CACHE = 16;

/** The answer to the message `data`, when it is a check. */
function answerTo(
  abaplint: Abaplint,
  data: unknown,
  getConfig: (json: string) => unknown,
): Answer | undefined {
  const received = readCheck(data);
  if (!received) return undefined;
  if (!received.ok) return answer(received.malformed, { error: 'malformed check' });
  const { text, filename, config } = received.check;
  try {
    return answer(received.check, {
      issues: issuesOf(abaplint, text, filename, getConfig(config)),
    });
  } catch (error) {
    return answer(received.check, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

let nextSession = 0;

/**
 * Serves abapWorkerLinter's checks with abaplint, in a worker: a module worker that runs
 * `serveAbapLinter(abaplint)` with `import * as abaplint from '@abaplint/core'`. `endpoint` is
 * the worker's global scope unless given: a MessagePort, say, or in a SharedWorker each connected
 * port (`onconnect = (event) => serveAbapLinter(abaplint, event.ports[0])`). Messages that are not
 * checks are ignored; a malformed check gets an error answer. Returns a disposer that removes its
 * message listener from `endpoint`.
 */
export function serveAbapLinter(
  abaplint: Abaplint,
  endpoint: AbapLintEndpoint = globalThis as unknown as AbapLintEndpoint,
): () => void {
  const session = `${Date.now().toString(36)}-${++nextSession}-${Math.random().toString(36).slice(2)}`;
  const readyMessage = ready(session);
  const configs = new Map<string, unknown>();
  const getConfig = (json: string): unknown => {
    if (configs.has(json)) return configs.get(json);
    const parsed = configOf(abaplint, json);
    if (configs.size >= MAX_CONFIG_CACHE) {
      const oldest = configs.keys().next().value;
      if (oldest !== undefined) configs.delete(oldest);
    }
    configs.set(json, parsed);
    return parsed;
  };
  const onMessage = (event: object): void => {
    const data = dataOf(event);
    const reply = data === HELLO ? readyMessage : answerTo(abaplint, data, getConfig);
    if (reply) endpoint.postMessage(reply);
  };
  endpoint.addEventListener('message', onMessage);
  try {
    endpoint.start?.();
    endpoint.postMessage(readyMessage);
  } catch (error) {
    endpoint.removeEventListener('message', onMessage);
    throw error;
  }
  return () => {
    endpoint.removeEventListener('message', onMessage);
  };
}
