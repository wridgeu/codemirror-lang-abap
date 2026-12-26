import { readFileSync, readdirSync } from 'node:fs';

import { fileTests } from '@lezer/generator/test';

const dir = new URL('.', import.meta.url);

/** The tests of the tree files (*.txt): each a text and the tree it gives. */
export const treeFiles = readdirSync(dir)
  .filter((file) => file.endsWith('.txt'))
  .map((file) => ({ file, tests: fileTests(readFileSync(new URL(file, dir), 'utf8'), file) }));
