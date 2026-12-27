import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// scripts/snapshot.mjs --public: what a release runs to bundle the server's current action list.
const SCRIPT = fileURLToPath(new URL('../scripts/snapshot.mjs', import.meta.url));
const action = (i: number, extra: Record<string, unknown> = {}) => ({ name: `area.things_${i}.list`, tool: 'area_read', mode: 'read', summary: `List things ${i}.`, available: true, ...extra });
const list = (n = 600, edit: (a: Record<string, unknown>[]) => void = () => {}) => {
  const actions: Record<string, unknown>[] = Array.from({ length: n }, (_, i) => action(i));
  edit(actions);
  return { count: actions.length, actions };
};

let server: Server | undefined;
let dir: string | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function serve(answer: (path: string) => { status: number; body: string; headers?: Record<string, string> }): Promise<string> {
  server = createServer((req, res) => {
    const a = answer(req.url ?? '');
    res.writeHead(a.status, { 'content-type': 'application/json', ...a.headers });
    res.end(a.body);
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function run(args: string[]): Promise<{ code: number; out: string; file: string | undefined }> {
  dir = mkdtempSync(join(tmpdir(), 'snapshot-test-'));
  const out = join(dir, 'snapshot.json');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args, '--out', out], { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', (code) => resolve({ code: code ?? -1, out: text, file: existsSync(out) ? readFileSync(out, 'utf8') : undefined }));
  });
}

describe('scripts/snapshot.mjs --public', () => {
  it('writes the server list: only the public fields, in the shape the CLI reads', async () => {
    const base = await serve((path) => (path === '/v1/action-catalog' ? { status: 200, body: JSON.stringify(list(600, (a) => { a[3] = action(3, { available: false, reason: 'Done in the admin.', extra: 'dropped' }); })) } : { status: 404, body: '{}' }));
    const r = await run(['--public', base]);
    expect(r.code, r.out).toBe(0);
    const written = JSON.parse(r.file!);
    expect(Object.keys(written)).toEqual(['generated_at', 'store_id', 'count', 'actions']);
    expect(written.store_id).toBeNull();
    expect(written.count).toBe(600);
    expect(written.actions[3]).toEqual({ name: 'area.things_3.list', tool: 'area_read', mode: 'read', summary: 'List things 3.', available: false, reason: 'Done in the admin.' });
    expect(written.actions[0]).toEqual({ name: 'area.things_0.list', tool: 'area_read', mode: 'read', summary: 'List things 0.', available: true });
  });

  const refused: [string, () => { status: number; body: string; headers?: Record<string, string> }][] = [
    ['a server without the route', () => ({ status: 404, body: '{}' })],
    ['a server error', () => ({ status: 503, body: 'down' })],
    ['a redirect', () => ({ status: 302, body: '', headers: { location: 'https://elsewhere.example/v1/action-catalog' } })],
    ['an answer that is not JSON', () => ({ status: 200, body: '<html>' })],
    ['a list that is too short', () => ({ status: 200, body: JSON.stringify(list(20)) })],
    ['a name that breaks the naming rule', () => ({ status: 200, body: JSON.stringify(list(600, (a) => { a[5]!.name = 'area.things; rm -rf'; })) })],
    ['a mode that is neither read nor write', () => ({ status: 200, body: JSON.stringify(list(600, (a) => { a[5]!.mode = 'admin'; })) })],
    ['a terminal escape in a summary', () => ({ status: 200, body: JSON.stringify(list(600, (a) => { a[5]!.summary = 'List \u001b[2Jthings'; })) })],
    ['a right-to-left override in a summary', () => ({ status: 200, body: JSON.stringify(list(600, (a) => { a[5]!.summary = 'List \u202ethings'; })) })],
    ['a summary of the wrong type', () => ({ status: 200, body: JSON.stringify(list(600, (a) => { a[5]!.summary = { text: 'x' }; })) })],
    ['the same name twice', () => ({ status: 200, body: JSON.stringify(list(600, (a) => { a[6]!.name = a[5]!.name; })) })],
    ['an address in a summary', () => ({ status: 200, body: JSON.stringify(list(600, (a) => { a[5]!.summary = 'See https://internal.example/x'; })) })],
    ['an id in a summary', () => ({ status: 200, body: JSON.stringify(list(600, (a) => { a[5]!.summary = 'Store 44bd061f-78a8-4799-a44a-4fb3d042f685'; })) })],
  ];
  for (const [what, answer] of refused) {
    it(`${what}: nothing is written; a release keeps the committed file and goes on`, async () => {
      const base = await serve(answer);
      const strict = await run(['--public', base]);
      expect(strict.code, what).toBe(1);
      expect(strict.file, what).toBeUndefined();
      const lenient = await run(['--public', base, '--keep-on-failure']);
      expect(lenient.code, what).toBe(0);
      expect(lenient.file, what).toBeUndefined();
      expect(lenient.out).toContain('snapshot.json kept as committed');
    });
  }

  it('plain http is refused for anything but this machine, before any request', async () => {
    const r = await run(['--public', 'http://example.com']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('must be https');
    expect(r.file).toBeUndefined();
  });

  it('a server that cannot be reached: kept as committed', async () => {
    const r = await run(['--public', 'http://127.0.0.1:9', '--keep-on-failure']);
    expect(r.code).toBe(0);
    expect(r.file).toBeUndefined();
  });
});
