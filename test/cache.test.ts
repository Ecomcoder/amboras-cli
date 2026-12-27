import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSnapshot } from '../src/cache.js';
import { hostKey } from '../src/paths.js';
import { FakeApi } from './fake-server.js';
import { Sandbox } from './harness.js';

let api: FakeApi;
let box: Sandbox;
let stopped = false;
beforeEach(async () => {
  api = await new FakeApi().start();
  box = new Sandbox(api);
  box.env.AMBORAS_TOKEN = api.issue().access_token;
  stopped = false;
});
afterEach(async () => {
  if (!stopped) await api.stop();
  box.cleanup();
});
const goOffline = async (): Promise<void> => {
  await api.stop();
  stopped = true;
};

const listFile = (): string => join(box.cacheDir, hostKey(api.url), '_default', 'actions.json');
const cached = (): any => JSON.parse(readFileSync(listFile(), 'utf8'));
const listGets = (): number => api.seen('/v1/actions', 'GET').length;
const HOUR = 3600_000;

describe('action list cache', () => {
  it('first fetch stores the list with its ETag, per API host and store', async () => {
    const r = await box.cli('actions', 'sync');
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${api.actions.length} actions (updated).\n`);
    expect(cached().etag).toBe('"v1"');
    expect(cached().actions).toHaveLength(api.actions.length);
    expect(api.actions.length).toBeGreaterThan(1200);

    await box.cli('actions', 'sync', '--store', '00000000-0000-4000-8000-0000000000bb');
    expect(existsSync(join(listFile(), '..', '..', '00000000-0000-4000-8000-0000000000bb', 'actions.json'))).toBe(true);
    expect(api.seen('/v1/actions', 'GET')[1]!.query.get('store_id')).toBe('00000000-0000-4000-8000-0000000000bb');
  });

  it('is not revalidated within the hour', async () => {
    await box.cli('actions', 'sync');
    box.clock += HOUR - 1000;
    expect((await box.cli('orders', 'list')).code).toBe(0);
    expect((await box.cli('actions', '--search', 'cancel')).code).toBe(0);
    expect(listGets()).toBe(1);
  });

  it('revalidates with If-None-Match after an hour; 304 keeps the body', async () => {
    await box.cli('actions', 'sync');
    const first = cached();
    box.clock += HOUR + 1000;
    expect((await box.cli('orders', 'list')).code).toBe(0);
    const reval = api.seen('/v1/actions', 'GET')[1]!;
    expect(reval.headers['if-none-match']).toBe('"v1"');
    expect(cached().checked_at).toBe(box.clock);
    expect(cached().fetched_at).toBe(first.fetched_at);
    // and that check counts for the next hour
    await box.cli('orders', 'list');
    expect(listGets()).toBe(2);
  });

  it('`actions sync` revalidates at once and picks up a changed list', async () => {
    await box.cli('actions', 'sync');
    expect((await box.cli('actions', 'sync')).stdout).toContain('already up to date');
    api.etag = '"v2"';
    api.actions.push({ name: 'loyalty.points.grant', tool: 'loyalty_write', mode: 'write', summary: 'Grant points', available: true });
    expect((await box.cli('actions', 'sync')).stdout).toContain('(updated)');
    expect(cached().etag).toBe('"v2"');
    expect((await box.cli('loyalty', '--help')).stdout).toContain('points');
  });

  it('finds an action the API gained since the last check, without waiting for the hour', async () => {
    await box.cli('actions', 'sync');
    api.etag = '"v2"';
    api.actions.push({ name: 'loyalty.points.list', tool: 'loyalty_read', mode: 'read', summary: 'List points', available: true });
    const r = await box.cli('loyalty', 'points', 'list', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).ran).toBe('loyalty.points.list');
  });

  it('uses the stale cache and prints one line when the API errors while revalidating', async () => {
    await box.cli('actions', 'sync');
    box.clock += 3 * HOUR;
    api.intercept = (q) => (q.path === '/v1/actions' ? { status: 503, body: { error: { code: 'unavailable', message: 'Try again shortly.' } } } : undefined);
    const r = await box.cli('orders', 'list', '--json', '--yes'); // --yes: an out-of-date list is not trusted to say "read"
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).ran).toBe('orders.orders.list');
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toMatch(/^warning: could not refresh the action list \(Try again shortly\.\); using the copy cached 3 h ago/);
  });

  it('uses the stale cache and prints one line when offline', async () => {
    await box.cli('actions', 'sync');
    box.clock += 2 * HOUR;
    await goOffline();
    const r = await box.cli('actions', '--search', 'orders.orders.cancel');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('orders.orders.cancel');
    expect(r.stderr.match(/^warning:/gm)).toHaveLength(1);
  });

  it('help and completion read only the disk cache: no request, and they work offline', async () => {
    await box.cli('actions', 'sync');
    box.clock += 5 * HOUR; // long stale: help still must not revalidate
    const before = api.requests.length;
    const online = [await box.cli('--help'), await box.cli('orders', '--help'), await box.cli('orders', 'orders', '--help'), await box.cli('help', 'checkout'), await box.cli('completion', 'bash'), await box.cli('__complete', 'orders', '')];
    expect(api.requests.length).toBe(before);
    await goOffline();
    const offline = [await box.cli('--help'), await box.cli('orders', '--help'), await box.cli('orders', 'orders', '--help'), await box.cli('help', 'checkout'), await box.cli('completion', 'bash'), await box.cli('__complete', 'orders', '')];
    for (const [i, r] of offline.entries()) {
      expect(r.code).toBe(0);
      expect(r.stderr).toBe('');
      expect(r.stdout).toBe(online[i]!.stdout);
    }
    expect(offline[0]!.stdout).toContain('orders');
    expect(offline[1]!.stdout).toContain('cancel');
  });

  it('with no cache and no network, says to sign in and sync (exit 5)', async () => {
    await goOffline();
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(5);
    expect(r.stderr).toContain('no action list is cached yet');
    expect(r.stderr).toContain('amboras login');
    expect(r.stderr).toContain('amboras actions sync');

    const help = await box.cli('orders', '--help');
    expect(help.code).toBe(2);
    expect(help.stderr).toContain('No action list is cached yet. Run `amboras login`, then `amboras actions sync`.');
    expect((await box.cli('--help')).stdout).toContain('None cached yet.');
  });
});

describe('action help cache', () => {
  it("fetches an action's help once and keys it with the list's ETag", async () => {
    await box.cli('actions', 'sync');
    const helpGets = (): number => api.seen('/v1/actions/orders.orders.list', 'GET').length;
    const first = await box.cli('orders', 'orders', 'list', '--help');
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('Lists orders, newest first.');
    expect(helpGets()).toBe(1);

    const again = await box.cli('orders', 'list', '--help'); // short form, same action
    expect(again.stdout).toBe(first.stdout);
    expect((await box.cli('describe', 'orders.orders.list')).stdout).toBe(first.stdout);
    expect(helpGets()).toBe(1);

    api.etag = '"v2"';
    api.help['orders.orders.list'] = { does: 'Lists orders (new text).' };
    await box.cli('actions', 'sync');
    expect((await box.cli('orders', 'list', '--help')).stdout).toContain('new text');
    expect(helpGets()).toBe(2);
  });

  it('falls back to the cached summary when the help cannot be fetched', async () => {
    await box.cli('actions', 'sync');
    await goOffline();
    const r = await box.cli('orders', 'orders', 'cancel', '--help');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('orders.orders.cancel  [write]');
    expect(r.stdout).toContain('Cancel an order');
    expect(r.stderr).toContain("note: could not fetch this action's parameters");
  });
});

describe('snapshot hook', () => {
  it('returns undefined when no snapshot.json is bundled (none ships in v0)', async () => {
    expect(readdirSync(new URL('..', import.meta.url))).not.toContain('snapshot.json');
    expect(await loadSnapshot()).toBeUndefined();
  });
});
