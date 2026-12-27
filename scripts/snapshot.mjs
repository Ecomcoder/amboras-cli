#!/usr/bin/env node
// Writes snapshot.json: the action list bundled with a release, so help and completion work before
// the first sign-in. Two sources:
//
//   node scripts/snapshot.mjs --public https://mcp.amboras.com     (what the release runs)
//       reads GET <url>/v1/action-catalog, the server's action list that needs no sign-in. With
//       --keep-on-failure, a server that cannot be read or an answer that fails a check leaves the
//       committed snapshot.json as it is and exits 0: a release is never blocked by this.
//
//   npm run build && node scripts/snapshot.mjs --store <a store id of yours>     (by hand, signed in)
//       reads the list through the built CLI. Use it against a server without /v1/action-catalog.
//
// Either way the file holds only names, tools, modes, summaries and availability, and it is refused
// if anything in it looks like an id, an address or a secret.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const root = fileURLToPath(new URL('..', import.meta.url));
const keep = process.argv.includes('--keep-on-failure');
/** Stops without writing. With --keep-on-failure the committed file stays and the run goes on. */
const giveUp = (why) => {
  console.error(keep ? `snapshot.json kept as committed: ${why}` : why);
  process.exit(keep ? 0 : 1);
};

const MAX_BYTES = 4 * 1024 * 1024;
// The CLI's own naming rule (src/cache.ts).
const NAME = /^[a-z0-9_]+(\.[a-z0-9_]+){2}$/;
const TOOL = /^[a-z0-9_]+$/;

/** GET <base>/v1/action-catalog: https only, no redirect, a size cap, 20 s. */
async function fromServer(base) {
  let url;
  try {
    url = new URL('/v1/action-catalog', base);
  } catch {
    return giveUp(`--public needs a URL, got "${String(base).slice(0, 60)}"`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) return giveUp('--public must be https');
  let text;
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json' } });
    if (response.status !== 200) return giveUp(`${url.host} answered ${response.status} for /v1/action-catalog`);
    text = await response.text();
  } catch (e) {
    return giveUp(`${url.host} could not be read (${e?.name ?? 'error'})`);
  }
  if (text.length > MAX_BYTES) return giveUp(`the list is ${text.length} bytes, over the ${MAX_BYTES} limit`);
  try {
    return JSON.parse(text).actions;
  } catch {
    return giveUp('the answer is not JSON');
  }
}

/** The list through the built CLI, as the signed-in maintainer. */
function fromCli(store) {
  const scratch = mkdtempSync(join(tmpdir(), 'amboras-snapshot-'));
  try {
    // A cache of its own, so the list comes from the server now and not from this machine's cache.
    const r = spawnSync(process.execPath, [join(root, 'dist/cli.js'), 'actions', '--json', '--store', store, ...(arg('--api-url') ? ['--api-url', arg('--api-url')] : [])], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, XDG_CACHE_HOME: scratch },
    });
    if (r.status === 0) return JSON.parse(r.stdout);
    return giveUp(`could not read the action list (exit ${r.status}). Are you signed in? Run \`amboras login\`.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const store = arg('--store') ?? process.env.AMBORAS_STORE;
const actions = arg('--public') ? await fromServer(arg('--public')) : store ? fromCli(store) : undefined;
if (actions === undefined) {
  console.error('usage: node scripts/snapshot.mjs --public <https url> [--keep-on-failure]\n       node scripts/snapshot.mjs --store <store id> [--api-url <url>]');
  process.exit(2);
}
if (!Array.isArray(actions) || actions.length < 500 || actions.length > 20_000) giveUp(`refusing to write a snapshot of ${Array.isArray(actions) ? actions.length : 'no'} actions`);
// Every entry is checked field by field: this text ends up in every user's terminal.
const printable = (v, max) => typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(v);
const bad = actions.findIndex(
  (a) =>
    typeof a !== 'object' || a === null ||
    !printable(a.name, 120) || !NAME.test(a.name) || !printable(a.tool, 60) || !TOOL.test(a.tool) ||
    (a.mode !== 'read' && a.mode !== 'write') || !printable(a.summary, 600) || typeof a.available !== 'boolean' ||
    (a.reason !== undefined && !printable(a.reason, 300)),
);
if (bad !== -1) giveUp(`refusing to write: entry ${bad} is not an action as this file holds them`);
if (new Set(actions.map((a) => a.name)).size !== actions.length) giveUp('refusing to write: a name appears twice');
// A public file: only the five public fields, and nothing that looks like an id, an address or a secret.
const kept = actions.map((a) => ({ name: a.name, tool: a.tool, mode: a.mode, summary: a.summary, available: a.available, ...(a.reason ? { reason: a.reason } : {}) }));
// `generated_at` says how old the list is; the version it ships in is decided at release.
const text = JSON.stringify({ generated_at: new Date().toISOString().slice(0, 10), store_id: null, count: kept.length, actions: kept });
const suspicious = [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i, /https?:\/\//i, /eyJ[A-Za-z0-9_-]{10,}/, /\b(sk|pk|rk|amc)_[A-Za-z0-9_-]{8,}/];
for (const re of suspicious) {
  const hit = re.exec(text);
  if (hit) giveUp(`refusing to write: the list contains "${hit[0].slice(0, 12)}…" (${re})`);
}
// --out is for the tests; a release writes the package's own file.
writeFileSync(arg('--out') ?? join(root, 'snapshot.json'), text + '\n');
console.log(`snapshot.json: ${kept.length} actions, ${kept.filter((a) => !a.available).length} unavailable, ${(text.length / 1024).toFixed(0)} KB`);
