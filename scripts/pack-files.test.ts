import assert from 'node:assert/strict';
import { it } from 'node:test';

import { namedFiles } from './pack-files.ts';

it('names the files of main, module, types and every exports target, once each', () => {
  const manifest = {
    main: './dist/cjs/index.js',
    module: './dist/index.js',
    types: './dist/cjs/index.d.ts',
    exports: {
      '.': {
        'abap-source': './src/index.ts',
        import: { types: './dist/index.d.ts', default: './dist/index.js' },
        require: { types: './dist/cjs/index.d.ts', default: './dist/cjs/index.js' },
      },
      './package.json': './package.json',
    },
  };
  assert.deepEqual(namedFiles(manifest).toSorted(), [
    'dist/cjs/index.d.ts',
    'dist/cjs/index.js',
    'dist/index.d.ts',
    'dist/index.js',
    'package.json',
    'src/index.ts',
  ]);
});
