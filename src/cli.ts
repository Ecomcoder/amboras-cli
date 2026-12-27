#!/usr/bin/env node
import { defaultIO } from './io.js';
import { run } from './main.js';

// `amboras … | head` closes stdout early; that is not an error worth a stack trace.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0);
});

process.exitCode = await run(process.argv.slice(2), await defaultIO());
