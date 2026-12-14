// Root `prepare`: points git at the hooks in .githooks, unless another hooks path is set. Does nothing in CI or outside a git
// checkout (a source tarball, no git installed), so `npm ci` never fails because of it.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const projectRoot = realpathSync(fileURLToPath(new URL('../', import.meta.url)));

const git = (...args: string[]): string =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** The configured hooks path, or '' when none is set (git config exits 1 then). */
function hooksPath(): string {
  try {
    return git('config', '--get', 'core.hooksPath');
  } catch {
    return '';
  }
}

/** Points git at .githooks, unless someone set another hooks path (shared by all worktrees). */
function enableHooks(): void {
  if (git('rev-parse', '--is-inside-work-tree') !== 'true') return;
  const topLevel = realpathSync(git('rev-parse', '--show-toplevel'));
  if (topLevel !== projectRoot) return;
  const current = hooksPath();
  if (current === '' || current === '.githooks') git('config', 'core.hooksPath', '.githooks');
  else process.stderr.write(`core.hooksPath is ${current}: the hooks in .githooks stay off.\n`);
}

if (!process.env.CI) {
  try {
    enableHooks();
  } catch {
    // Not a git checkout, or git is missing: nothing to set up.
  }
}
