import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { fileTests } from '@lezer/generator/test';

import { parser } from '../src/parser.ts';

const dir = new URL('.', import.meta.url);

for (const file of readdirSync(dir).filter((f) => f.endsWith('.txt'))) {
  describe(file, () => {
    for (const { name, run } of fileTests(readFileSync(new URL(file, dir), 'utf8'), file)) {
      it(name, () => run(parser));
    }
  });
}
