import { describe, it } from 'node:test';

import { parser } from '../src/index.ts';
import { treeFiles } from './tree-tests.ts';

for (const { file, tests } of treeFiles) {
  describe(file, () => {
    for (const { name, run } of tests) it(name, () => run(parser));
  });
}
