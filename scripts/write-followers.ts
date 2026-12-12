// `npm run generate:followers`: writes packages/lezer-abap/src/followers.ts from abaplint's grammar.
// An entry of its own, so keyword-followers.ts needs no guard (Node 24.0 lacks import.meta.main)
// to tell running from being imported by check-followers.test.ts.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { FOLLOWERS_FILE, followersSource } from './keyword-followers.ts';

writeFileSync(FOLLOWERS_FILE, followersSource());
process.stdout.write(`wrote ${fileURLToPath(FOLLOWERS_FILE)}\n`);
