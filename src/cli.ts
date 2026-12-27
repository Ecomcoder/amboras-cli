#!/usr/bin/env node
import { defaultIO } from './io.js';
import { run } from './main.js';

// `amboras … | head` closes stdout early; that is not an error worth a stack trace.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0);
});

const code = await run(process.argv.slice(2), await defaultIO());
process.exitCode = code;
// Exit once the output is written, and not when the event loop empties: a request that timed out or
// was abandoned can keep its socket connecting for ten more seconds, and nothing is owed to it.
const flushed = (stream: NodeJS.WriteStream): Promise<void> => new Promise((done) => (stream.writable ? stream.write('', () => done()) : done()));
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(code);
