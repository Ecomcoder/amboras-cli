// Cold-start benchmark: spawns the built CLI N times per command against a 1,300-action disk cache.
// Usage: npm run build && node scripts/bench.mjs [runs]
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runs = Number(process.argv[2] ?? 30);
const dir = mkdtempSync(join(tmpdir(), 'amboras-bench-'));
const areas = Array.from({ length: 26 }, (_, i) => ['orders', 'products', 'customers', 'inventory', 'checkout'][i] ?? `area${i}`);
const actions = [];
for (const a of areas)
  for (const r of [a, 'settings', 'rules', 'exports', 'imports', 'tags', 'notes', 'events', 'items', 'links'])
    for (const v of ['list', 'get', 'count', 'create', 'update'])
      actions.push({ name: `${a}.${r}.${v}`, tool: `${a}_read`, mode: v.length > 5 ? 'write' : 'read', summary: `Does ${v} on ${a} ${r}, with the fields and filters the plan of the store allows it to use.`, available: true });
const cache = join(dir, 'cache', 'amboras', 'https_mcp.amboras.com_443', '_default');
mkdirSync(cache, { recursive: true });
const file = join(cache, 'actions.json');
writeFileSync(file, JSON.stringify({ etag: '"bench"', fetched_at: Date.now(), checked_at: Date.now(), count: actions.length, actions }));
const env = { ...process.env, XDG_CACHE_HOME: join(dir, 'cache'), XDG_CONFIG_HOME: join(dir, 'config'), AMBORAS_API_URL: '', AMBORAS_STORE: '' };

function time(label, cmd, args) {
  const ms = [];
  for (let i = 0; i < runs + 3; i++) {
    const t = process.hrtime.bigint();
    const r = spawnSync(cmd, args, { env, stdio: 'pipe' });
    if (r.status !== 0) throw new Error(`${label}: exit ${r.status}\n${r.stderr}`);
    if (i >= 3) ms.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  ms.sort((a, b) => a - b);
  const q = (p) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))].toFixed(0);
  console.log(`${label.padEnd(34)} median ${q(0.5)} ms   p90 ${q(0.9)} ms   min ${ms[0].toFixed(0)} ms`);
}

console.log(`node ${process.version}, ${process.platform}/${process.arch}, ${actions.length} actions, cache ${(statSync(file).size / 1024).toFixed(0)} KB, ${runs} runs each`);
time('node -e 0 (baseline)', process.execPath, ['-e', '0']);
time('amboras --version', process.execPath, ['dist/cli.js', '--version']);
time('amboras --help', process.execPath, ['dist/cli.js', '--help']);
time('amboras orders --help', process.execPath, ['dist/cli.js', 'orders', '--help']);
time('amboras orders orders --help', process.execPath, ['dist/cli.js', 'orders', 'orders', '--help']);
time('amboras __complete orders ""', process.execPath, ['dist/cli.js', '__complete', 'orders', '']);
rmSync(dir, { recursive: true, force: true });
