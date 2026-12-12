// The command line of compare:tokens (compare-tokens.ts), apart so it can be tested directly.
import { parseArgs } from 'node:util';

/** The count an option gives. `Number('nope')` is NaN, which would pass every gate. */
function countOption(option: string, value: string): number {
  if (/^\d+$/u.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  throw new Error(`--${option} takes a whole number, not ${value}.`);
}

/** The one value given for `option`: parseArgs would take the last of several unchecked. */
function single(option: string, given: string[] | undefined): string | undefined {
  if (given && given.length > 1) throw new Error(`--${option} is given more than once.`);
  return given?.[0];
}

/** The options and paths in `args`; throws with what is wrong with them. */
export function compareTokensArgs(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: { max: { type: 'string', multiple: true }, top: { type: 'string', multiple: true } },
    allowPositionals: true,
  });
  const top = countOption('top', single('top', values.top) ?? '80');
  const max = single('max', values.max);
  return {
    top,
    max: max === undefined ? Infinity : countOption('max', max),
    paths: positionals,
  };
}
