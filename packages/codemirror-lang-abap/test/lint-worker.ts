// The worker of lint.test.ts: abaplint behind serveAbapLinter, on its own thread, served on the
// port the test hands over.
import { type MessagePort, workerData } from 'node:worker_threads';

import * as abaplint from '@abaplint/core';
import { serveAbapLinter } from 'codemirror-lang-abap/lint';

serveAbapLinter(abaplint, (workerData as { port: MessagePort }).port);
