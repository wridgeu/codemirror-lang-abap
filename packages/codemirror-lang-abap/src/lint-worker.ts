// The worker side of abapWorkerLinter: runs abaplint behind serveAbapLinter with no @codemirror/*
// imports, so worker bundles stay small and do not pull in editor code.
import type { AbapLintEndpoint } from './lint-client.ts';
import { type Abaplint, configOf, issuesOf } from './lint-core.ts';
import { answer, type Check, dataOf, HELLO, readCheck, ready } from './lint-protocol.ts';

export type { AbapLintEndpoint } from './lint-client.ts';
export type { Abaplint } from './lint-core.ts';

/** The issues abaplint finds in `check`, or the message of the error it throws. */
function resultOf(check: Check, abaplint: Abaplint, parse: (json: string) => unknown) {
  try {
    return { issues: issuesOf(abaplint, check.text, check.filename, parse(check.config)) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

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
  const readyMessage = ready(String(Math.random()));
  // Recent parsed configurations: parsing takes about as long as checking a short document.
  const configs = new Map<string, unknown>();
  const MAX_CONFIGS = 16;
  const parse = (json: string): unknown => {
    if (configs.has(json)) return configs.get(json);
    const config = configOf(abaplint, json);
    if (configs.size >= MAX_CONFIGS) configs.delete(configs.keys().next().value!);
    configs.set(json, config);
    return config;
  };
  const onMessage = (event: object): void => {
    const data = dataOf(event);
    if (data === HELLO) {
      endpoint.postMessage(readyMessage);
      return;
    }
    const received = readCheck(data);
    if (received?.ok) {
      const { check } = received;
      endpoint.postMessage(answer(check, resultOf(check, abaplint, parse)));
    } else if (received) {
      endpoint.postMessage(answer(received.malformed, { error: 'malformed check' }));
    }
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
