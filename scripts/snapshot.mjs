#!/usr/bin/env node
// Writes snapshot.json: the action list bundled with a release, so help and completion work before
// the first sign-in. Run by a maintainer who is signed in (`amboras login`), before tagging a release:
//
//   npm run build && node scripts/snapshot.mjs --store <a store id of yours>
//
// The list is the same for every store apart from availability; nothing about the store is kept.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const store = arg('--store') ?? process.env.AMBORAS_STORE;
if (!store) {
  console.error('usage: node scripts/snapshot.mjs --store <store id> [--api-url <url>]');
  process.exit(2);
}
const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'amboras-snapshot-'));
let actions;
try {
  // A cache of its own, so the list comes from the server now and not from this machine's cache.
  const r = spawnSync(process.execPath, [join(root, 'dist/cli.js'), 'actions', '--json', '--store', store, ...(arg('--api-url') ? ['--api-url', arg('--api-url')] : [])], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, XDG_CACHE_HOME: scratch },
  });
  if (r.status === 0) actions = JSON.parse(r.stdout);
  else console.error(`could not read the action list (exit ${r.status}). Are you signed in? Run \`amboras login\`.`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

if (actions === undefined) process.exit(1);
if (!Array.isArray(actions) || actions.length < 500) {
  console.error(`refusing to write a snapshot of ${Array.isArray(actions) ? actions.length : 'no'} actions`);
  process.exit(1);
}
// A public file: only the five public fields, and nothing that looks like an id, an address or a secret.
const kept = actions.map((a) => ({ name: a.name, tool: a.tool, mode: a.mode, summary: a.summary, available: a.available, ...(a.reason ? { reason: a.reason } : {}) }));
// `cli_version` ties the file to one release: a test fails when package.json moves on without a fresh snapshot.
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const text = JSON.stringify({ cli_version: version, store_id: null, count: kept.length, actions: kept });
const suspicious = [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i, /https?:\/\//i, /eyJ[A-Za-z0-9_-]{10,}/, /\b(sk|pk|rk|amc)_[A-Za-z0-9_-]{8,}/];
for (const re of suspicious) {
  const hit = re.exec(text);
  if (hit) {
    console.error(`refusing to write: the list contains "${hit[0].slice(0, 12)}…" (${re})`);
    process.exit(1);
  }
}
writeFileSync(join(root, 'snapshot.json'), text + '\n');
console.log(`snapshot.json: ${kept.length} actions, ${kept.filter((a) => !a.available).length} unavailable, ${(text.length / 1024).toFixed(0)} KB`);
