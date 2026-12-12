import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

// The subpath exports each package must have, listed by hand: the tests below check each of them.
const subpaths = {
  'lezer-abap': ['.', './words'],
  'codemirror-lang-abap': ['.', './description', './lint', './sql'],
};
const packages = Object.keys(subpaths) as (keyof typeof subpaths)[];
const root = new URL('../packages/', import.meta.url);

interface Entry {
  import: { types: string; default: string };
  require: { types: string; default: string };
}

/** The package's subpath exports with their entries, package.json left out; exactly `subpaths`. */
function entries(name: keyof typeof subpaths): [string, Entry][] {
  const json = JSON.parse(readFileSync(new URL(`${name}/package.json`, root), 'utf8'));
  const found = Object.entries<Entry>(json.exports).filter(([path]) => path !== './package.json');
  assert.deepEqual(
    found.map(([path]) => path),
    subpaths[name],
  );
  return found;
}

describe('packaging', () => {
  for (const name of packages) {
    it(`${name} exports every entry as ES module and CommonJS, with types`, () => {
      for (const [path, entry] of entries(name)) {
        assert.match(entry.import.default, /^\.\/dist\/[\w/]+\.js$/u, path);
        assert.equal(entry.import.types, entry.import.default.replace(/\.js$/u, '.d.ts'), path);
        assert.equal(entry.require.default, entry.import.default.replace('/dist/', '/dist/cjs/'));
        assert.equal(entry.require.types, entry.import.types.replace('/dist/', '/dist/cjs/'));
      }
    });

    it(`${name} loads every entry with require`, () => {
      // The build (npm run build, part of verify before pack:check) writes dist/: without it this fails
      // rather than skip what CommonJS consumers load.
      const built = existsSync(new URL(`${name}/dist/cjs/package.json`, root));
      assert.ok(built, `${name} has no CommonJS build: run npm run build first`);
      for (const [path] of entries(name)) {
        const id = path === '.' ? name : `${name}${path.slice(1)}`;
        // A plain Node without the abap-source condition, as a CommonJS consumer would load it.
        const keys = execFileSync(
          process.execPath,
          ['-e', `console.log(Object.keys(require(${JSON.stringify(id)})).length)`],
          { cwd: new URL(name, root), encoding: 'utf8' },
        );
        assert.ok(Number(keys) > 0, id);
      }
    });
  }
});
