// Test oracle: parses ABAP files with lezer-abap and with abaplint and compares the blocks (IF,
// LOOP, METHOD, ...) by where they start, then lists lezer-abap's error nodes. Exits with 1 on
// any difference. Usage: node --conditions=abap-source scripts/compare-parse.ts <file.abap>...
import { readFileSync } from 'node:fs';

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

type Node = abaplint.INode;

/** Blocks by start as `line:column` (1-based, as abaplint counts) from abaplint's structure. */
function abaplintBlocks(source: string) {
  const file = new abaplint.MemoryFile('zcheck.prog.abap', source);
  const obj = new abaplint.Registry().addFile(file).parse().getFirstObject();
  const blocks = new Map<string, string>();
  const walk = (node: Node) => {
    if (!(node instanceof abaplint.Nodes.StructureNode)) return;
    const block = BLOCKS[node.get().constructor.name];
    const start = node.getFirstToken().getStart();
    if (block) blocks.set(`${start.getRow()}:${start.getCol()}`, block);
    for (const child of node.getChildren()) walk(child);
  };
  const structure = (obj as abaplint.ABAPObject | undefined)?.getABAPFiles()[0]?.getStructure();
  if (structure) walk(structure);
  return blocks;
}

/** Blocks by start as `line:column`, and the error positions, from lezer-abap's tree. */
function lezerBlocks(source: string) {
  const lineStarts = [0];
  for (const m of source.matchAll(/\n/gu)) lineStarts.push(m.index + 1);
  const position = (offset: number) => {
    const line = lineStarts.findLastIndex((start) => start <= offset);
    return `${line + 1}:${offset - (lineStarts[line] ?? 0) + 1}`;
  };
  const blocks = new Map<string, string>();
  const errors: string[] = [];
  parser.parse(source).iterate({
    enter(node) {
      if (node.type.isError) errors.push(position(node.from));
      else if (Object.values(BLOCKS).includes(node.name))
        blocks.set(position(node.from), node.name);
    },
  });
  return { blocks, errors };
}

/** The differences for one file, one line each. */
function compare(path: string) {
  const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const theirs = abaplintBlocks(source);
  const { blocks: ours, errors } = lezerBlocks(source);
  const lines = source.split('\n');
  const show = (at: string) => `${path}:${at} ${lines[Number.parseInt(at, 10) - 1]?.trim()}`;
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

const differences = process.argv.slice(2).flatMap(compare);
for (const line of differences) process.stdout.write(`${line}\n`);
process.stdout.write(`${differences.length} differences\n`);
process.exitCode = differences.length ? 1 : 0;
