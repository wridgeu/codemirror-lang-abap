// Shared .abap file discovery and object-name pattern for compare-parse and compare-tokens.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Matches a complete abapGit object basename (`name.(prog|clas|intf|fugr).abap`, case-insensitive). */
export const OBJECT_FILE = /^[^.]+\.(prog|clas|intf|fugr)\.abap$/iu;

/** The .abap files a path names: itself, or those in the folder and its subfolders. */
export function abapFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.abap$/iu.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}
