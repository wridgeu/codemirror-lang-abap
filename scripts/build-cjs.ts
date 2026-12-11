// Package `build` step: marks dist/cjs (the CommonJS build of tsconfig.cjs.json) as CommonJS, so
// Node and TypeScript read its .js and .d.ts files as CommonJS inside the ESM package.
import { writeFileSync } from 'node:fs';

writeFileSync('dist/cjs/package.json', '{ "type": "commonjs" }\n');
