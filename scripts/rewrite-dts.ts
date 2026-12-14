// Rewrites relative `.ts` specifiers in emitted `.d.ts` files to `.js` so consumers on
// TypeScript < 5.7 (where `.ts` extensions in declarations trigger TS5097) resolve types cleanly.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

for (const dir of process.argv.slice(2)) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.d.ts')) continue;
    const file = join(dir, entry.name);
    const before = readFileSync(file, 'utf8');
    const after = before.replaceAll(/(from\s+['"]\.\.?\/[^'"]+)\.ts(['"])/gu, '$1.js$2');
    if (after !== before) writeFileSync(file, after, 'utf8');
  }
}
