import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeApi, type Recorded } from './fake-server.js';
import { Sandbox } from './harness.js';

let api: FakeApi;
let box: Sandbox;
beforeEach(async () => {
  api = await new FakeApi().start();
  box = new Sandbox(api);
  box.env.AMBORAS_TOKEN = api.issue().access_token;
  await box.cli('actions', 'sync');
  api.requests.length = 0;
});
afterEach(async () => {
  await api.stop();
  box.cleanup();
});

const posts = (): Recorded[] => api.seen(/^\/v1\/actions\/./, 'POST');
const lastPost = (): Recorded => posts().at(-1)!;
const fail = (status: number, error: object, headers?: Record<string, string>): void => {
  api.intercept = (q) => (q.method === 'POST' && q.path.startsWith('/v1/actions/') ? { status, body: { error }, headers } : undefined);
};

describe('nested commands', () => {
  it('amboras <area> <resource> <verb> runs area.resource.verb', async () => {
    expect((await box.cli('orders', 'orders', 'list')).code).toBe(0);
    expect(lastPost().path).toBe('/v1/actions/orders.orders.list');
    expect((await box.cli('checkout', 'design', 'get')).code).toBe(0);
    expect(lastPost().path).toBe('/v1/actions/checkout.design.get');
    expect(lastPost().json).toEqual({ params: {} });
  });

  it('accepts the short form when area and resource are the same word', async () => {
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(0);
    expect(lastPost().path).toBe('/v1/actions/orders.orders.list');
    // not for other resources
    expect((await box.cli('checkout', 'get')).code).toBe(0); // checkout.checkout.get exists in the fixture
    expect((await box.cli('store', 'list')).code).toBe(2); // store.store.* does not
  });

  it('`run <name>` is the same call', async () => {
    expect((await box.cli('run', 'orders.orders.list', '-p', 'limit=2')).code).toBe(0);
    expect(lastPost().path).toBe('/v1/actions/orders.orders.list');
    expect(lastPost().json.params).toEqual({ limit: 2 });
  });

  it('`stores` runs store.connected_stores.list', async () => {
    const r = await box.cli('stores', '--json', '--store', '00000000-0000-4000-8000-000000000001');
    expect(r.code).toBe(0);
    expect(lastPost().path).toBe('/v1/actions/store.connected_stores.list');
    expect(lastPost().json).toEqual({ params: {} });
  });

  it('area help lists resources and verbs; resource help lists verbs with summaries', async () => {
    const area = await box.cli('orders', '--help');
    expect(area.code).toBe(0);
    expect(area.stdout).toContain('Usage: amboras orders <resource> <verb>');
    expect(area.stdout).toMatch(/ {2}orders {3}\(short form: amboras orders <verb>\)\n {4}list {2}get {2}count {2}create\* {2}update\* {2}delete\* {2}cancel\*/);
    expect(area.stdout).toContain('  settings\n');

    const resource = await box.cli('orders', 'orders', '--help');
    expect(resource.stdout).toContain('Usage: amboras orders orders <verb>');
    expect(resource.stdout).toMatch(/cancel {2}\[write\] {2}Cancel an order/);
    expect((await box.cli('help', 'orders', 'orders')).stdout).toBe(resource.stdout);

    const unavailable = await box.cli('payments', 'payouts', '--help', '--all');
    expect(unavailable.stdout).toContain('not available (owner only): Create a payout');
    expect(posts()).toHaveLength(0);
  });

  it("action help prints whatever keys the API's help has", async () => {
    const r = await box.cli('orders', 'list', '--help');
    expect(r.stdout).toContain('orders.orders.list  [read]');
    expect(r.stdout).toContain('Usage: amboras orders list [parameters]');
    expect(r.stdout).toContain('Query:\n  limit  number\n  status  string');
    expect(r.stdout).toContain('Surprise key:\n  {\n    "nested"');
    const create = await box.cli('describe', 'products.products.create');
    expect(create.stdout).toContain('Body:\n  title  string  (required)\n  price  number');
    expect(create.stdout).toContain('Money:\n  storage units');
    expect(JSON.parse((await box.cli('describe', 'products.products.create', '--json')).stdout).money).toBe('storage units');
  });

  it('suggests on a mistyped command and never guesses (exit 2)', async () => {
    const area = await box.cli('ordrs', 'list');
    expect(area.code).toBe(2);
    expect(area.stderr).toContain('error: unknown command "amboras ordrs"');
    expect(area.stderr).toContain('Did you mean: amboras orders?');

    const builtIn = await box.cli('logn');
    expect(builtIn.code).toBe(2);
    expect(builtIn.stderr).toContain('Did you mean: amboras login?');

    const verb = await box.cli('orders', 'orders', 'lst');
    expect(verb.code).toBe(2);
    expect(verb.stderr).toContain('Did you mean: amboras orders orders list?');

    const shortVerb = await box.cli('orders', 'cancle');
    expect(shortVerb.stderr).toContain('amboras orders cancel');

    // no prefix abbreviations
    const prefix = await box.cli('ord', 'list');
    expect(prefix.code).toBe(2);
    expect((await box.cli('run', 'orders.orders.lis')).code).toBe(2);
    expect(posts()).toHaveLength(0);
  });

  it('an incomplete command shows what is below it (exit 2)', async () => {
    const r = await box.cli('orders');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('"amboras orders" is not a complete command');
    expect(r.stderr).toContain('Resources:');
    expect(r.stdout).toBe('');
  });

  it('built-in help: --help, -h and `help <command>` agree; bare amboras prints the overview', async () => {
    const a = await box.cli('login', '--help');
    expect(a.stdout).toContain('Usage: amboras login');
    expect((await box.cli('login', '-h')).stdout).toBe(a.stdout);
    expect((await box.cli('help', 'login')).stdout).toBe(a.stdout);
    const top = await box.cli();
    expect(top.code).toBe(0);
    expect(top.stdout).toContain('Commands:');
    expect(top.stdout).toMatch(/Store commands \(\d+ actions\):\n {2}orders {2}products/);
    expect((await box.cli('--version')).stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
    const bad = await box.cli('whoami', '--jsno');
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('unknown flag --jsno');
    expect(bad.stderr).toContain('Did you mean --json?');
  });
});

describe('parameters', () => {
  it('--param values are JSON when they parse, else text', async () => {
    await box.cli('orders', 'list', '-p', 'limit=5', '--param', 'paid=true', '-p', 'tags=["a","b"]', '-p', 'filter={"status":"open"}', '-p', 'q=blue mug', '-p', 'note=a=b', '-p', 'zip="00123"', '-p', 'none=null');
    expect(lastPost().json.params).toEqual({ limit: 5, paid: true, tags: ['a', 'b'], filter: { status: 'open' }, q: 'blue mug', note: 'a=b', zip: '00123', none: null });
  });

  it('unknown --name value flags after a store command are parameters; global flags are not', async () => {
    const r = await box.cli('products', 'list', '--limit', '5', '--status=draft', '--featured', '--json', '--store', '00000000-0000-4000-8000-000000000002');
    expect(r.code).toBe(0);
    expect(lastPost().json).toEqual({ params: { limit: 5, status: 'draft', featured: true }, store_id: '00000000-0000-4000-8000-000000000002' });
    expect(() => JSON.parse(r.stdout)).not.toThrow();
  });

  it('later sources override earlier ones, in command-line order', async () => {
    const file = join(box.dir, 'params.json');
    writeFileSync(file, JSON.stringify({ limit: 1, from: 'file', only_file: true }));
    await box.cli('orders', 'list', '--params-file', file, '--params', '{"limit":2,"from":"params"}', '-p', 'limit=3', '--limit', '4');
    expect(lastPost().json.params).toEqual({ limit: 4, from: 'params', only_file: true });
    await box.cli('orders', 'list', '-p', 'limit=3', '--params', '{"limit":2}');
    expect(lastPost().json.params).toEqual({ limit: 2 });
  });

  it('--params-file - reads stdin', async () => {
    box.stdin = '{"limit": 9}';
    await box.cli('orders', 'list', '--params-file', '-');
    expect(lastPost().json.params).toEqual({ limit: 9 });
  });

  it('rejects malformed parameters before calling the API (exit 2)', async () => {
    for (const args of [['-p', 'limit'], ['--params', '[1]'], ['--params', '{oops'], ['--params-file', '/no/such/file.json'], ['--param']]) {
      const r = await box.cli('orders', 'list', ...args);
      expect(r.code, args.join(' ')).toBe(2);
    }
    expect(posts()).toHaveLength(0);
  });

  it('sends the store from --store, AMBORAS_STORE or `stores use`, in that order', async () => {
    await box.cli('stores', 'use', '00000000-0000-4000-8000-00000000000a');
    await box.cli('orders', 'list');
    expect(lastPost().json.store_id).toBe('00000000-0000-4000-8000-00000000000a');
    box.env.AMBORAS_STORE = '00000000-0000-4000-8000-00000000000b';
    await box.cli('orders', 'list');
    expect(lastPost().json.store_id).toBe('00000000-0000-4000-8000-00000000000b');
    await box.cli('orders', 'list', '--store', '00000000-0000-4000-8000-00000000000c');
    expect(lastPost().json.store_id).toBe('00000000-0000-4000-8000-00000000000c');
    delete box.env.AMBORAS_STORE;
    await box.cli('stores', 'unset');
    await box.cli('orders', 'list');
    expect(lastPost().json.store_id).toBeUndefined();
  });
});

describe('write confirmation', () => {
  const create = ['products', 'products', 'create', '-p', 'title=Mug'];

  it('asks on a terminal and runs on "y"', async () => {
    box.stdinIsTTY = true;
    box.answers = ['y'];
    const r = await box.cli(...create, '--store', '00000000-0000-4000-8000-000000000009');
    expect(r.code).toBe(0);
    expect(box.prompts).toEqual(['Run products.products.create in 00000000-0000-4000-8000-000000000009? [y/N] ']);
    expect(posts()).toHaveLength(1);
  });

  it('does not run on anything but yes (exit 2)', async () => {
    box.stdinIsTTY = true;
    for (const answer of ['n', '', 'maybe']) {
      box.answers = [answer];
      const r = await box.cli(...create);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('cancelled; nothing was run');
    }
    expect(posts()).toHaveLength(0);
  });

  it('refuses when stdin is not a terminal and --yes is absent (exit 2)', async () => {
    const r = await box.cli(...create);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Pass --yes');
    expect(box.prompts).toHaveLength(0);
    expect(posts()).toHaveLength(0);
  });

  it('--yes / -y runs without asking', async () => {
    expect((await box.cli(...create, '--yes')).code).toBe(0);
    box.stdinIsTTY = true;
    expect((await box.cli('run', 'products.products.create', '-y')).code).toBe(0);
    expect(box.prompts).toHaveLength(0);
    expect(posts()).toHaveLength(2);
  });

  it('read actions never ask', async () => {
    box.stdinIsTTY = true;
    expect((await box.cli('orders', 'list')).code).toBe(0);
    expect(box.prompts).toHaveLength(0);
  });
});

describe('exit codes and errors', () => {
  it('0 on success', async () => {
    expect((await box.cli('orders', 'list')).code).toBe(0);
  });

  it('1 when the action fails, with the API message and code on stderr', async () => {
    fail(422, { code: 'invalid_params', message: 'limit must be at most 100.' });
    const r = await box.cli('orders', 'list', '--limit', '500');
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('error: limit must be at most 100.\ncode: invalid_params\n');
    expect(r.stdout).toBe('');
    for (const [status, code] of [[400, 'invalid_request'], [402, 'plan_required'], [403, 'not_allowed'], [404, 'no_such_action'], [500, 'internal']] as const) {
      fail(status, { code, message: 'no' });
      const e = await box.cli('orders', 'list');
      expect(e.code, code).toBe(1);
      expect(e.stderr).toContain(`code: ${code}`);
    }
  });

  it('1 on a non-JSON 5xx body', async () => {
    api.intercept = (q) => (q.method === 'POST' ? { status: 502 } : undefined);
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('code: http_502');
  });

  it('2 on usage errors', async () => {
    expect((await box.cli('run')).code).toBe(2);
    expect((await box.cli('completion', 'powershell')).code).toBe(2);
    expect((await box.cli('orders', 'list', '--timeout', 'soon')).code).toBe(2);
    expect((await box.cli('--api-url', 'not a url', 'whoami')).code).toBe(2);
  });

  it('3 when the token is rejected', async () => {
    api.accessTokens.clear();
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('code: invalid_token');
  });

  it('4 when rate limited, with the seconds to wait', async () => {
    fail(429, { code: 'rate_limited', message: 'Slow down.', retry_after: 17 }, { 'retry-after': '17' });
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(4);
    expect(r.stderr).toContain('error: rate limited; retry in 17 s');
    fail(429, { code: 'rate_limited', message: 'Slow down.' }, { 'retry-after': '8' });
    expect((await box.cli('orders', 'list')).stderr).toContain('retry in 8 s');
  });

  it('5 on a network failure and on a timeout', async () => {
    const dead = await box.cli('orders', 'list', '--api-url', 'http://127.0.0.1:9');
    expect(dead.code).toBe(5);
    expect(dead.stderr).toContain('cannot reach 127.0.0.1:9');

    api.postDelayMs = 600;
    const slow = await box.cli('orders', 'list', '--timeout', '0.2');
    expect(slow.code).toBe(5);
    expect(slow.stderr).toContain('timed out after 0.2 s');
  });

  it('store_required lists the stores and says to pass --store (exit 2)', async () => {
    fail(409, { code: 'store_required', message: 'Name a store.', details: { stores: [{ store_id: 'st_a', name: 'Alpha', role: 'owner', access: 'full' }, { store_id: 'st_b', name: 'Beta', role: 'member', access: 'read' }] } });
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('code: store_required');
    expect(r.stderr).toContain('  st_a  Alpha  (owner, full)');
    expect(r.stderr).toContain('  st_b  Beta  (member, read)');
    expect(r.stderr).toContain('Pass --store <id>');
  });

  it('insufficient_scope says to sign in again with the scope', async () => {
    fail(403, { code: 'insufficient_scope', message: 'Needs orders:write.', scope: 'orders:write' }, { 'www-authenticate': 'Bearer error="insufficient_scope", scope="orders:write"' });
    const r = await box.cli('orders', 'cancel', '-p', 'id=1', '--yes');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('This connection needs more access.');
    expect(r.stderr).toContain('amboras login --scope "orders:write"');
  });
});

describe('--json', () => {
  it('stdout is exactly the JSON data and nothing else', async () => {
    const r = await box.cli('orders', 'list', '--limit', '3', '--json', '--verbose');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ ran: 'orders.orders.list', params: { limit: 3 }, store_id: null });
    expect(r.stderr).toContain('> POST'); // verbose goes to stderr, never stdout

    for (const args of [['actions', '--tool', 'orders_read'], ['actions', 'sync'], ['whoami'], ['stores'], ['describe', 'orders.orders.list'], ['orders', 'orders', '--help'], ['stores', 'use', '00000000-0000-4000-8000-00000000000a'], ['logout']]) {
      const out = await box.cli(...args, '--json');
      expect(out.code, args.join(' ')).toBe(0);
      expect(() => JSON.parse(out.stdout), args.join(' ')).not.toThrow();
    }
    const listed = JSON.parse((await box.cli('actions', '--tool', 'orders_read', '--search', 'ORDERS.ORDERS', '--json')).stdout);
    expect(listed.map((a: any) => a.name)).toEqual(['orders.orders.list', 'orders.orders.get', 'orders.orders.count']);
  });

  it("on failure stdout stays empty and stderr is the API's {error} JSON", async () => {
    fail(422, { code: 'invalid_params', message: 'Bad.', fields: ['limit'] });
    const r = await box.cli('orders', 'list', '--json');
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(JSON.parse(r.stderr)).toEqual({ error: { code: 'invalid_params', message: 'Bad.', fields: ['limit'] } });

    const local = await box.cli('products', 'products', 'create', '--json');
    expect(local.code).toBe(2);
    expect(local.stdout).toBe('');
    expect(JSON.parse(local.stderr).error.code).toBe('usage');
  });
});

describe('completion', () => {
  it('the scripts are static: they ask `amboras __complete` and carry no word from the action list', async () => {
    for (const shell of ['bash', 'zsh', 'fish']) {
      const r = await box.cli('completion', shell);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('amboras __complete');
      for (const word of ['orders', 'products', 'checkout', 'design', 'cancel']) expect(r.stdout, `${shell}: ${word}`).not.toContain(word);
    }
  });

  it('__complete walks areas, resources, verbs, the short form, action names and flags', async () => {
    const c = async (...w: string[]): Promise<string[]> => (await box.cli('__complete', ...w)).stdout.split('\n').filter(Boolean);
    expect(await c('')).toEqual(expect.arrayContaining(['login', 'run', 'orders', 'products', 'store']));
    expect(await c('ord')).toEqual(['orders']);
    expect(await c('orders', '')).toEqual(expect.arrayContaining(['orders', 'settings', 'list', 'cancel']));
    expect(await c('orders', 'orders', 'c')).toEqual(['count', 'create', 'cancel']);
    expect(await c('checkout', 'design', '')).toEqual(['get', 'update']);
    expect(await c('orders', 'list', '')).toEqual([]);
    expect(await c('run', 'orders.orders.c')).toEqual(['orders.orders.count', 'orders.orders.create', 'orders.orders.cancel']);
    expect(await c('orders', 'list', '--p')).toEqual(['--param', '--params', '--params-file']);
    expect(await c('completion', '')).toEqual(['bash', 'zsh', 'fish']);
    expect(await c('--store', 'x', 'checkout', 'des')).toEqual([]); // flag values are not understood; see README
  });
});

describe('output manners', () => {
  it('colour only on a terminal, and never with --no-color or NO_COLOR', async () => {
    expect((await box.cli('orders', '--help')).stdout).not.toContain('\x1b[');
    box.stdoutIsTTY = true;
    expect((await box.cli('orders', '--help')).stdout).toContain('\x1b[1mUsage:\x1b[0m');
    expect((await box.cli('orders', '--help', '--no-color')).stdout).not.toContain('\x1b[');
    box.env.NO_COLOR = '1';
    expect((await box.cli('orders', '--help')).stdout).not.toContain('\x1b[');
  });

  it('an unknown command on a fresh cache does not warn about the list', async () => {
    api.accessTokens.clear(); // any refresh attempt would fail
    const r = await box.cli('zzzz', 'list');
    expect(r.code).toBe(2);
    expect(r.stderr).not.toContain('warning');
  });

  it('with --json the error document is the last stderr line; --quiet makes it the only one', async () => {
    api.accessTokens.clear();
    box.clock += 2 * 3600_000; // stale list: revalidation fails and warns
    const stale = await box.cli('orders', 'list', '--json');
    expect(stale.code).toBe(3);
    const lines = stale.stderr.trim().split('\n');
    expect(lines[0]).toMatch(/^warning:/);
    expect(JSON.parse(lines.at(-1)!).error.code).toBe('invalid_token');
    const quiet = await box.cli('orders', 'list', '--json', '--quiet');
    expect(JSON.parse(quiet.stderr).error.code).toBe('invalid_token');
  });
});
