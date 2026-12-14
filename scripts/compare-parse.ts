// Test oracle: parses ABAP files with lezer-abap and with abaplint and compares the blocks (IF,
// LOOP, METHOD, ...) by where they start, then lists lezer-abap's error nodes. Exits with 1 on
// any difference. With --require-structure it also exits with 1 when abaplint gives a file no
// structure (its blocks go unchecked). Usage: node --conditions=abap-source
// scripts/compare-parse.ts [--require-structure] <file or folder>... (folders: their .abap files,
// in subfolders too).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

import abaplint from '@abaplint/core';
import { parser } from 'lezer-abap';

// abaplint structure: our block node. Branches (ELSE, CATCH, WHEN, ...) are left out: their
// headers are already checked as statements of the enclosing block.
const BLOCKS: Readonly<Record<string, string>> = {
  If: 'IfBlock',
  Case: 'CaseBlock',
  CaseType: 'CaseBlock',
  Loop: 'LoopBlock',
  LoopAtScreen: 'LoopBlock',
  LoopExtract: 'LoopBlock',
  At: 'AtBlock',
  AtFirst: 'AtBlock',
  AtLast: 'AtBlock',
  Do: 'DoBlock',
  While: 'WhileBlock',
  Try: 'TryBlock',
  Select: 'SelectBlock',
  With: 'WithBlock',
  CatchSystemExceptions: 'CatchSystemExceptionsBlock',
  Provide: 'ProvideBlock',
  OnChange: 'OnChangeBlock',
  Chain: 'ChainBlock',
  TestSeam: 'TestSeamBlock',
  TestInjection: 'TestInjectionBlock',
  Enhancement: 'EnhancementBlock',
  EnhancementSection: 'EnhancementSectionBlock',
  Define: 'DefineBlock',
  ExecSQL: 'ExecSqlBlock',
  ClassDefinition: 'ClassBlock',
  ClassImplementation: 'ClassBlock',
  Interface: 'InterfaceBlock',
  Method: 'MethodBlock',
  Form: 'FormBlock',
  FunctionModule: 'FunctionBlock',
  Module: 'ModuleBlock',
};

const BLOCK_NAMES = new Set(Object.values(BLOCKS));

type Node = abaplint.INode;

// Object files abaplint reads by their own rules; others are read as a program.
const OBJECT_FILE = /\.(prog|clas|intf|fugr)\.abap$/u;

/**
 * Blocks by start as `line:column` (1-based, as abaplint counts) from abaplint's structure, or
 * null when abaplint gives none (a statement it cannot read anywhere in the file).
 */
function abaplintBlocks(path: string, source: string) {
  const name = OBJECT_FILE.test(path) ? basename(path) : 'zcheck.prog.abap';
  const file = new abaplint.MemoryFile(name, source);
  const obj = new abaplint.Registry().addFile(file).parse().getFirstObject();
  const blocks = new Map<string, string>();
  const walk = (node: Node) => {
    if (!(node instanceof abaplint.Nodes.StructureNode)) return;
    const block = BLOCKS[node.get().constructor.name];
    if (block) {
      const start = node.getFirstToken().getStart();
      blocks.set(`${start.getRow()}:${start.getCol()}`, block);
    }
    for (const child of node.getChildren()) walk(child);
  };
  const structure = (obj as abaplint.ABAPObject | undefined)?.getABAPFiles()[0]?.getStructure();
  if (!structure) return null;
  walk(structure);
  return blocks;
}

/** Blocks by start as `line:column`, and the error positions, from lezer-abap's tree. */
function lezerBlocks(source: string) {
  const lineStarts = [0];
  for (let pos = source.indexOf('\n'); pos !== -1; pos = source.indexOf('\n', pos + 1)) {
    lineStarts.push(pos + 1);
  }
  let line = 0;
  const position = (offset: number) => {
    while (line + 1 < lineStarts.length && lineStarts[line + 1]! <= offset) line++;
    return `${line + 1}:${offset - (lineStarts[line] ?? 0) + 1}`;
  };
  const blocks = new Map<string, string>();
  const errors: string[] = [];
  parser.parse(source).iterate({
    enter(node) {
      if (node.type.isError) errors.push(position(node.from));
      else if (BLOCK_NAMES.has(node.name)) blocks.set(position(node.from), node.name);
    },
  });
  return { blocks, errors };
}

/** The differences for one file, one line each. */
function compare(path: string) {
  const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const theirs = abaplintBlocks(path, source);
  const { blocks: ours, errors } = lezerBlocks(source);
  const lines = source.split('\n');
  const show = (at: string) => `${path}:${at} ${lines[Number.parseInt(at, 10) - 1]?.trim()}`;
  if (!theirs) {
    unchecked.push(path);
    return errors.map((at) => `error ${show(at)}`);
  }
  comparedBlocks += theirs.size;
  return [
    ...[...theirs]
      .filter(([at, b]) => ours.get(at) !== b)
      .map(([at, b]) => `missing ${b} ${show(at)}`),
    ...[...ours]
      .filter(([at, b]) => theirs.get(at) !== b)
      .map(([at, b]) => `extra ${b} ${show(at)}`),
    ...errors.map((at) => `error ${show(at)}`),
  ];
}

/** The .abap files a path names: itself, or those in the folder and its subfolders. */
function abapFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.abap'))
    .map((entry) => join(entry.parentPath, entry.name));
}

// Files abaplint gives no structure for: only their error nodes are compared.
const unchecked: string[] = [];
let comparedBlocks = 0;

/** Exits 2 with `problem` and the usage. */
function usage(problem: string): never {
  process.stderr.write(
    `compare:parse: ${problem}\nusage: compare:parse [--require-structure] <file or folder>...\n`,
  );
  process.exit(2);
}

function parse() {
  try {
    return parseArgs({
      options: { 'require-structure': { type: 'boolean' } },
      allowPositionals: true,
    });
  } catch (error) {
    return usage((error as Error).message);
  }
}

const { values, positionals } = parse();
const files = positionals.flatMap(abapFiles);
// Comparing nothing would report 0 differences.
if (!files.length) usage('give the .abap files or folders to compare.');
const differences = files.flatMap(compare);
for (const path of unchecked)
  process.stdout.write(`no abaplint structure, blocks unchecked: ${path}\n`);
process.stdout.write(`${files.length} files, ${unchecked.length} without abaplint structure\n`);
for (const line of differences) process.stdout.write(`${line}\n`);
process.stdout.write(`${differences.length} differences\n`);
// A file abaplint cannot read (or a corpus with zero blocks) would otherwise pass unchecked.
const missingStructure =
  values['require-structure'] === true && (unchecked.length > 0 || comparedBlocks === 0);
if (missingStructure) {
  const reason =
    unchecked.length > 0
      ? 'files without abaplint structure (--require-structure)\n'
      : 'no abaplint blocks compared (--require-structure)\n';
  process.stdout.write(reason);
}
process.exitCode = differences.length || missingStructure ? 1 : 0;
