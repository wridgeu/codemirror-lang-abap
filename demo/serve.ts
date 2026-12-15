import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

import { build } from 'esbuild';

const root = resolve(import.meta.dirname);
const dist = join(root, 'dist');
const port = Number(process.env.PORT ?? 4173);

await build({
  entryPoints: [join(root, 'main.ts'), join(root, 'abaplint.worker.ts')],
  outdir: dist,
  bundle: true,
  format: 'esm',
  sourcemap: true,
  target: 'es2022',
  plugins: [
    {
      name: 'shim-node-crypto',
      setup(api) {
        // oxlint-disable-next-line eslint/require-unicode-regexp -- esbuild compiles filters as Go regexes (no /u flag)
        api.onResolve({ filter: /^crypto$/ }, () => ({ path: 'crypto', namespace: 'shim' }));
        // oxlint-disable-next-line eslint/require-unicode-regexp -- esbuild compiles filters as Go regexes (no /u flag)
        api.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
          contents: 'export default {};',
          loader: 'js',
        }));
      },
    },
  ],
});

if (process.argv.includes('--build-only')) {
  process.exit(0);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const server = createServer((req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0]!;
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/u, '');
  const filePath = resolve(root, rel);
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const content = readFileSync(filePath);
    res.writeHead(200, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' });
    res.end(content);
  } catch {
    res.writeHead(404).end('Not found');
  }
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  process.stdout.write(`codemirror-lang-abap demo running at http://127.0.0.1:${actualPort}\n`);
});
