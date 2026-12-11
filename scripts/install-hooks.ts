// Root `prepare`: points git at the hooks in .githooks. Does nothing in CI or outside a git
// checkout (a source tarball, no git installed), so `npm ci` never fails because of it.
import { execFileSync } from 'node:child_process';

const git = (...args: string[]): string =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

if (!process.env.CI) {
  try {
    if (git('rev-parse', '--is-inside-work-tree') === 'true') {
      git('config', 'core.hooksPath', '.githooks');
    }
  } catch {
    // Not a git checkout, or git is missing: nothing to set up.
  }
}
