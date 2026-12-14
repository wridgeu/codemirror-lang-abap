// `npm run generate:followers`: writes packages/lezer-abap/src/followers.ts from abaplint's grammar.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { FOLLOWERS_FILE, followersSource } from './keyword-followers.ts';

writeFileSync(FOLLOWERS_FILE, followersSource());
process.stdout.write(`wrote ${fileURLToPath(FOLLOWERS_FILE)}\n`);
