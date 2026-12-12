// The files a package.json names, which its pack must hold (check-pack.ts).

/** The paths in an exports value: a target, or conditions and subpaths that lead to targets. */
function targets(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(targets);
}

/** The files `manifest` names in main, module, types and exports, relative to the package. */
export function namedFiles(manifest: Record<string, unknown>): string[] {
  const { main, module, types, exports } = manifest;
  const paths = [main, module, types, ...targets(exports)].filter(
    (path): path is string => typeof path === 'string',
  );
  return [...new Set(paths.map((path) => path.replace(/^\.\//u, '')))];
}
