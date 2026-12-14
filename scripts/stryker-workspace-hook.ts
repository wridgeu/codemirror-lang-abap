// Node resolution hook for Stryker sandboxes: redirects cross-workspace imports (`lezer-abap`)
// to the sandbox's own mutated workspace sources instead of the symlinked root node_modules.
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const WORKSPACE_EXPORTS = new Map<string, string>([
  ['lezer-abap', 'packages/lezer-abap/src/index.ts'],
  ['lezer-abap/words', 'packages/lezer-abap/src/words.ts'],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = WORKSPACE_EXPORTS.get(specifier);
    if (target !== undefined) {
      return { url: pathToFileURL(join(process.cwd(), target)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
