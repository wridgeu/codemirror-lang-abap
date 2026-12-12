// Test oracle: parses ABAP files with lezer-abap and with abaplint and compares, word by word, whether
// each is a keyword or a name (abaplint: a fixed word or a name its grammar matches by pattern).
// Prints the mismatches grouped by word and statement, most frequent first, with an example each.
// With --max <n> it exits with 1 when there are more than n mismatches: pass the last count to
// keep it from rising. Usage: node --conditions=abap-source scripts/compare-tokens.ts [--max <n>]
// [--top <n>] <file or folder>... (folders: their .abap files, in subfolders too).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

import abaplint from '@abaplint/core';
import { parser } from 'lezer-abap';

// Our token names that read as names; the others are keywords or symbols.
const NAMES = new Set([
  'Identifier',
  'VariableDefinition',
  'TypeName',
  'BuiltinFunction',
  'BuiltinConstant',
  'Self',
  'SystemVariable',
  'FieldSymbol',
  'HostVariable',
]);
// Our names abaplint reads as fixed words: built-in types, functions and constants.
const BUILTINS = new Set([
  'TypeName',
  'BuiltinFunction',
  'BuiltinConstant',
  'Self',
  'SystemVariable',
]);
// Statements abaplint does not parse into keywords and names.
const SKIPPED = new Set(['Unknown', 'MacroCall', 'MacroContent', 'NativeSQL', 'Comment']);
// Object files abaplint reads by their own rules; others are read as a program.
const OBJECT_FILE = /\.(prog|clas|intf|fugr)\.abap$/u;

const isKeyword = (name: string) =>
  /^[A-Z_]+$/u.test(name) ||
  ['Keyword', 'OperatorWord', 'EventKeyword', 'SectionKeyword', 'DeclarationKeyword'].includes(
    name,
  );

/** Mismatches by `abaplint->ours word [statement]`, with a count and the first example. */
const tally = new Map<string, { count: number; example: string }>();
let compared = 0;

/** Leaf tokens of lezer-abap's tree by start offset: their node names. */
function ourTokens(source: string) {
  const ours = new Map<number, string>();
  parser.parse(source).iterate({
    enter(node) {
      if (!node.node.firstChild && node.to > node.from) ours.set(node.from, node.name);
    },
  });
  return ours;
}

/** abaplint's statements of the file at `path` with text `source`. */
function abaplintStatements(path: string, source: string) {
  const name = OBJECT_FILE.test(path) ? basename(path) : 'zcheck.prog.abap';
  const file = new abaplint.Registry()
    .addFile(new abaplint.MemoryFile(name, source))
    .parse()
    .getFirstObject() as abaplint.ABAPObject | undefined;
  return file?.getABAPFiles()[0]?.getStatements() ?? [];
}

/** What our token `name` reads as: `name`, `kw`, or itself (a symbol). */
function ourKind(name: string) {
  if (NAMES.has(name)) return 'name';
  return isKeyword(name) ? 'kw' : name;
}

/** Counts a mismatch under `key`, with `example` if it is the first. */
function record(key: string, example: () => string) {
  const entry = tally.get(key) ?? { count: 0, example: '' };
  entry.count++;
  entry.example ||= example();
  tally.set(key, entry);
}

/** A file's text, its lines, the offsets they start at and our tokens. */
interface Source {
  path: string;
  lines: string[];
  lineStarts: number[];
  ours: Map<number, string>;
}

/** Compares the words of one abaplint statement of `kind`. */
function compareStatement(file: Source, statement: abaplint.Nodes.StatementNode, kind: string) {
  for (const token of statement.getTokenNodes()) {
    const word = token.getFirstToken();
    const row = word.getRow();
    const mine = file.ours.get((file.lineStarts[row - 1] ?? 0) + word.getCol() - 1);
    if (!mine || !/^[A-Za-z_][\w-]*$/u.test(word.getStr())) continue;
    compared++;
    const theirs = token instanceof abaplint.Nodes.TokenNodeRegex ? 'name' : 'kw';
    if (theirs === ourKind(mine) || (theirs === 'kw' && BUILTINS.has(mine))) continue;
    record(
      `${theirs}->${mine} ${word.getStr().toLowerCase()} [${kind}]`,
      () => `${file.path}:${row} ${file.lines[row - 1]?.trim().slice(0, 90)}`,
    );
  }
}

/** Compares the words of one file. */
function compare(path: string) {
  const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const lineStarts = [0];
  for (const m of text.matchAll(/\n/gu)) lineStarts.push(m.index + 1);
  const file = { path, lines: text.split('\n'), lineStarts, ours: ourTokens(text) };
  for (const statement of abaplintStatements(path, text)) {
    const kind = statement.get().constructor.name;
    if (!SKIPPED.has(kind)) compareStatement(file, statement, kind);
  }
}

/** The .abap files a path names: itself, or those in the folder and its subfolders. */
function abapFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.abap'))
    .map((file) => join(path, file));
}

/** Exits 2 with `problem` and the usage. */
function usage(problem: string): never {
  process.stderr.write(
    `compare:tokens: ${problem}\nusage: compare:tokens [--max <n>] [--top <n>] <file or folder>...\n`,
  );
  process.exit(2);
}

/** The count an option gives. `Number('nope')` is NaN, which would pass every gate. */
function countOption(option: string, value: string): number {
  if (/^\d+$/u.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  return usage(`--${option} takes a whole number, not ${value}.`);
}

function parse() {
  try {
    return parseArgs({
      options: { max: { type: 'string', multiple: true }, top: { type: 'string', multiple: true } },
      allowPositionals: true,
    });
  } catch (error) {
    return usage((error as Error).message);
  }
}

/** The one value given for `option`: parseArgs would take the last of several unchecked. */
function single(option: string, given: string[] | undefined): string | undefined {
  if (given && given.length > 1) usage(`--${option} is given more than once.`);
  return given?.[0];
}

const { values, positionals } = parse();
const top = countOption('top', single('top', values.top) ?? '80');
const maxValue = single('max', values.max);
const max = maxValue === undefined ? Infinity : countOption('max', maxValue);
const files = positionals.flatMap(abapFiles);
// Comparing nothing would report 0 mismatches.
if (!files.length) usage('give the .abap files or folders to compare.');
for (const path of files) compare(path);
const sorted = [...tally].toSorted((a, b) => b[1].count - a[1].count);
const mismatches = sorted.reduce((sum, [, entry]) => sum + entry.count, 0);
for (const [key, { count, example }] of sorted.slice(0, top)) {
  process.stdout.write(`${count} ${key} | ${example}\n`);
}
process.stdout.write(
  `${files.length} files, ${compared} words compared, ${mismatches} mismatches\n`,
);
if (mismatches > max) {
  process.stdout.write(`more than the ${max} allowed (--max)\n`);
  process.exitCode = 1;
}
