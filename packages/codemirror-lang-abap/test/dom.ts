// happy-dom's window as the globals EditorView reads, for the test files that build editors. Each
// test file runs in a process of its own, so the globals stay that file's.
import { after } from 'node:test';

import { Window } from 'happy-dom';

const window = new Window();
Object.assign(globalThis, {
  window,
  document: window.document,
  MutationObserver: window.MutationObserver,
});
after(() => window.happyDOM.close());

/** The element editors mount in. */
export const parent = window.document.body as unknown as HTMLElement;
