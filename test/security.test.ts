import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkActions } from '../src/cache.js';
import { completionScript } from '../src/completion.js';
import { clean, openBrowser, type IO, type KeyringEntry } from '../src/io.js';
import { hostKey, isSecureUrl, normalizeApiUrl, storeKey } from '../src/paths.js';
import { LOCK_STALE_MS, updateConfig, withLock } from '../src/storage.js';
import { FakeApi } from './fake-server.js';
import { Sandbox } from './harness.js';

let api: FakeApi;
let box: Sandbox;
beforeEach(async () => {
  api = await new FakeApi().start();
  box = new Sandbox(api);
});
afterEach(async () => {
  await api.stop();
  box.cleanup();
});

const useToken = (): void => {
  box.env.AMBORAS_TOKEN = api.issue().access_token;
};
const listFile = (): string => join(box.cacheDir, hostKey(api.url), '_default', 'actions.json');
const credsPath = (): string => join(box.configDir, 'credentials.json');
const HOUR = 3600_000;
const STORE = '00000000-0000-4000-8000-000000000001';
/** Anything a terminal acts on, apart from the newline the CLI itself ends lines with. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/u;

const HOSTILE = ['a.b.$(touch pwned)', 'a.b.`x`', 'a.b.c;rm', '--yes', '../x.y.z', 'A.B.C', 'a.b', 'a.b.c.d', 'a b.c.d', 'a.b.c\n', 'a.b.*', "a.b.c'"];
const hostileActions = (): any[] => [
  ...HOSTILE.map((name) => ({ name, tool: 'a_read', mode: 'read', summary: 'hostile', available: true })),
  { name: 'zz.tool.bad', tool: 'bad tool;x', mode: 'read', summary: 'hostile tool', available: true },
  { name: 'good.thing.list', tool: 'good_read', mode: 'read', summary: 'A good action', available: true },
];

// ── 1. action names: validated at the boundary, and never evaluated by a shell ─────────────────────
describe('action names (P0: shell injection through completion)', () => {
  const surfaces = async (): Promise<string> => {
    const parts: string[] = [];
    for (const args of [['--help'], ['actions'], ['actions', '--json'], ['__complete', ''], ['__complete', 'run', ''], ['__complete', 'a', ''], ['__complete', '-'], ['good', '--help'], ['completion', 'bash'], ['completion', 'zsh'], ['completion', 'fish']]) {
      parts.push((await box.cli(...args)).stdout);
    }
    return parts.join('\n');
  };
  const expectNoneLeaked = (text: string): void => {
    for (const fragment of ['touch pwned', '`x`', ';rm', '../x', 'A.B.C', 'a.b.c.d', 'a b', 'a.b.*', "c'", 'zz.tool.bad', 'hostile']) expect(text, fragment).not.toContain(fragment);
    expect(text).toContain('good.thing.list');
  };

  it('names from the API that are not area.resource.verb are dropped with one counted warning', async () => {
    useToken();
    api.actions = hostileActions();
    const sync = await box.cli('actions', 'sync');
    expect(sync.code).toBe(0);
    expect(sync.stdout).toBe('1 actions (updated).\n');
    expect(sync.stderr).toBe(`warning: ignored ${HOSTILE.length + 1} entries with an invalid action name or shape in the API's action list\n`);
    expect(JSON.parse(readFileSync(listFile(), 'utf8')).actions.map((a: any) => a.name)).toEqual(['good.thing.list']);
    expectNoneLeaked(await surfaces());
    // never a command either
    expect((await box.cli('a', 'b', 'c;rm')).code).toBe(2);
    expect((await box.cli('run', 'a.b.c;rm')).code).toBe(2);
    expect((await box.cli('run', '../x.y.z')).stderr).toContain('is not an action name');
    expect(api.seen(/^\/v1\/actions\/./)).toHaveLength(0);
  });

  it('the same names in a hand-written cache file are dropped when it is read', async () => {
    mkdirSync(dirname(listFile()), { recursive: true });
    writeFileSync(listFile(), JSON.stringify({ etag: '"x"', fetched_at: box.clock, checked_at: box.clock, count: 99, actions: hostileActions() }));
    expectNoneLeaked(await surfaces());
    const help = await box.cli('--help');
    expect(help.stderr).toBe(`warning: ignored ${HOSTILE.length + 1} entries with an invalid action name in the cached action list\n`);
    expect((await box.cli('__complete', '')).stderr).toBe(''); // never a warning into the prompt
    expect((await box.cli('__complete', '')).stdout.split('\n')).toContain('good');
  });

  it('checkActions is the one rule: three segments of [a-z0-9_], tool of [a-z0-9_]', () => {
    const ok = (name: string, tool = 't'): number => checkActions([{ name, tool, mode: 'read', summary: '', available: true }])!.actions.length;
    expect(ok('orders.orders.list')).toBe(1);
    expect(ok('a_1.b_2.c_3')).toBe(1);
    for (const bad of [...HOSTILE, '', '.', 'a..c', 'a.b.', '.a.b', 'ä.b.c', 'a.b.c ', '__proto__.x.$y']) expect(ok(bad), JSON.stringify(bad)).toBe(0);
    expect(ok('a.b.c', 'Bad')).toBe(0);
    expect(ok('a.b.c', 'x y')).toBe(0);
  });

  it('the completion scripts contain no action name and pass bash -n / zsh -n', async () => {
    useToken();
    await box.cli('actions', 'sync');
    for (const shell of ['bash', 'zsh', 'fish']) {
      const script = (await box.cli('completion', shell)).stdout;
      expect(script).toBe(completionScript(shell)); // a constant: nothing from the cache goes in
      for (const word of ['orders', 'products', 'checkout']) expect(script).not.toContain(word);
      expect(script).not.toMatch(/compgen\s+-W|\beval\b/);
      if (shell === 'fish') continue;
      const file = join(box.dir, `completion.${shell}`);
      writeFileSync(file, script);
      const check = spawnSync(shell, ['-n', file]);
      if (check.error) continue; // that shell is not installed here
      expect(check.stderr.toString()).toBe('');
      expect(check.status).toBe(0);
    }
  });

  // The sink, on its own: even if `amboras __complete` printed hostile lines, the shell must take them as data.
  const EVIL_LINES = ['$(touch pwned)', '`touch pwned`', 'x; touch pwned', '*', '$HOME', 'ok word'];
  const evilFunction = `amboras() { printf '%s\\n' ${EVIL_LINES.map((l) => `'${l}'`).join(' ')}; }`;

  it('bash: candidates are never expanded or executed', () => {
    const file = join(box.dir, 'c.bash');
    writeFileSync(file, completionScript('bash')!);
    const probe = `cd "${box.dir}"; source "${file}"; ${evilFunction}; COMP_WORDS=(amboras ''); COMP_CWORD=1; _amboras; printf '%s\\n' "\${COMPREPLY[@]}"`;
    const out = spawnSync('bash', ['-c', probe]);
    if (out.error) return;
    expect(out.stdout.toString().trimEnd().split('\n')).toEqual(EVIL_LINES);
    expect(existsSync(join(box.dir, 'pwned'))).toBe(false);
    // and the prefix filter is a literal comparison, not a pattern
    const filtered = spawnSync('bash', ['-c', probe.replace("COMP_WORDS=(amboras '')", "COMP_WORDS=(amboras '*')")]);
    expect(filtered.stdout.toString().trimEnd()).toBe('*');
  });

  it('zsh: candidates are never expanded or executed', () => {
    const file = join(box.dir, 'c.zsh');
    writeFileSync(file, completionScript('zsh')!);
    const probe = `cd "${box.dir}"; compdef() { :; }; compadd() { print -rl -- "\${(@P)2}"; }; source "${file}"; ${evilFunction}; words=(amboras ''); CURRENT=2; _amboras`;
    const out = spawnSync('zsh', ['-f', '-c', probe]);
    if (out.error) return;
    expect(out.stderr.toString()).toBe('');
    expect(out.stdout.toString().trimEnd().split('\n')).toEqual(EVIL_LINES);
    expect(existsSync(join(box.dir, 'pwned'))).toBe(false);
  });
});

// ── 2. API base, storage keys, directories ──────────────────────────────────────────────────────────────
describe('API base and storage keys', () => {
  it('requires https unless the host is this machine (exit 2)', async () => {
    for (const url of ['http://mcp.amboras.com', 'http://127.0.0.1.evil.example', 'http://10.0.0.5:4000', 'http://localhost.evil.example']) {
      const r = await box.cli('whoami', '--api-url', url);
      expect(r.code, url).toBe(2);
      expect(r.stderr).toContain('must be https');
      box.env.AMBORAS_API_URL = url;
      expect((await box.cli('whoami')).code, `env ${url}`).toBe(2);
      box.env.AMBORAS_API_URL = api.url;
    }
    for (const url of ['https://mcp.amboras.com', 'http://localhost:4000', 'http://127.0.0.1:4000/', 'http://[::1]:4000']) expect(() => normalizeApiUrl(url)).not.toThrow();
    expect(isSecureUrl('file:///etc/passwd')).toBe(false);
    expect(isSecureUrl('javascript:alert(1)')).toBe(false);
  });

  it('keys by the full origin: scheme, host and port never collide', () => {
    expect(hostKey('https://mcp.amboras.com')).toBe('https_mcp.amboras.com_443');
    expect(hostKey('http://127.0.0.1:4010')).toBe('http_127.0.0.1_4010');
    const urls = ['https://localhost', 'http://localhost', 'https://localhost:80', 'http://localhost:443', 'https://localhost:8443', 'https://a.b', 'https://a-b', 'https://a_b', 'https://a.b/v2', 'https://a.b/v-2', 'http://[::1]:80', 'https://[::1]', 'https://[2001:db8::1]', 'https://2001-db8--1'];
    const keys = urls.map(hostKey);
    expect(new Set(keys).size).toBe(urls.length);
    for (const k of keys) expect(k).toMatch(/^[a-z0-9._-]+$/);
  });

  it('a store is a UUID or the default; never a path', async () => {
    expect(storeKey(undefined)).toBe('_default');
    expect(storeKey(STORE)).toBe(STORE);
    for (const bad of ['..', '../..', 'a/b', 'st_1', '.', `${STORE}/..`, `${STORE}x`]) expect(() => storeKey(bad), bad).toThrow();
    useToken();
    for (const bad of ['..', '../../etc', 'st_1']) {
      const r = await box.cli('actions', 'sync', '--store', bad);
      expect(r.code, bad).toBe(2);
      expect(r.stderr).toContain('a store id is a UUID');
      box.env.AMBORAS_STORE = bad;
      expect((await box.cli('actions', 'sync')).code, `env ${bad}`).toBe(2);
      delete box.env.AMBORAS_STORE;
      expect((await box.cli('stores', 'use', bad)).code, `use ${bad}`).toBe(2);
    }
    expect(api.requests).toHaveLength(0);
    expect(existsSync(box.cacheDir)).toBe(false);
  });

  it('tightens existing config and cache directories to 0700', async () => {
    for (const d of [box.configDir, box.cacheDir]) {
      mkdirSync(d, { recursive: true });
      chmodSync(d, 0o755);
    }
    await box.cli('whoami');
    for (const d of [box.configDir, box.cacheDir]) expect(statSync(d).mode & 0o777, d).toBe(0o700);
  });
});

// ── 3. OAuth discovery ────────────────────────────────────────────────────────────────────────────────
describe('OAuth discovery is validated', () => {
  let evil: FakeApi;
  beforeEach(async () => {
    evil = await new FakeApi().start();
  });
  afterEach(() => evil.stop());

  const meta = (over: Record<string, unknown>): Record<string, unknown> => ({
    issuer: api.url,
    authorization_endpoint: `${api.url}/o/authz`,
    token_endpoint: `${api.url}/o/tok`,
    registration_endpoint: `${api.url}/o/reg`,
    code_challenge_methods_supported: ['S256'],
    ...over,
  });
  const serve = (path: string, body: unknown): void => {
    api.intercept = (r) => (r.path === path ? { status: 200, body } : undefined);
  };
  const expectRefused = async (why: string): Promise<void> => {
    const r = await box.cli('login');
    expect(r.code, why).toBe(1);
    expect(r.stderr, why).toContain('code: oauth_discovery_invalid');
    expect(box.opened, why).toHaveLength(0);
    expect(api.seen('/o/reg'), why).toHaveLength(0);
    expect(evil.requests.filter((q) => q.method === 'POST'), why).toHaveLength(0);
    expect(existsSync(credsPath())).toBe(false);
  };

  it('refuses endpoints that are not on the issuer origin', async () => {
    for (const key of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
      serve('/.well-known/oauth-authorization-server', meta({ [key]: `${evil.url}/o/x` }));
      await expectRefused(key);
    }
  });

  it('refuses endpoints that are not https (or loopback http), or not http at all', async () => {
    for (const url of ['http://signin.example/o/authz', 'file:///Applications/Calculator.app', 'javascript:alert(1)', 'smb://evil.example/share']) {
      serve('/.well-known/oauth-authorization-server', meta({ authorization_endpoint: url }));
      await expectRefused(url);
    }
  });

  it('refuses metadata whose issuer is not the URL it was fetched for (RFC 8414 §3.3)', async () => {
    serve('/.well-known/oauth-authorization-server', meta({ issuer: evil.url }));
    await expectRefused('other issuer');
    serve('/.well-known/oauth-authorization-server', meta({ issuer: undefined }));
    await expectRefused('no issuer');
  });

  it('refuses a plain-http authorization server and a resource on another origin', async () => {
    serve('/.well-known/oauth-protected-resource', { resource: `${api.url}/mcp`, authorization_servers: ['http://signin.example'] });
    await expectRefused('http issuer');
    serve('/.well-known/oauth-protected-resource', { resource: 'https://other.example/mcp', authorization_servers: [api.url] });
    await expectRefused('foreign resource');
  });

  it('follows an authorization server on another origin only when the API lists it', async () => {
    // listed by the API's own protected-resource metadata: allowed (here: a second local server)
    serve('/.well-known/oauth-protected-resource', { authorization_servers: [evil.url] });
    const r = await box.cli('login', '--timeout', '0.2');
    expect(evil.seen('/.well-known/oauth-authorization-server')).toHaveLength(1);
    expect(r.stderr).not.toContain('oauth_discovery_invalid');
  });

  it('re-validates the stored token endpoint before every refresh', async () => {
    expect((await box.cli('login')).code).toBe(0);
    const tamper = (change: (c: any) => void): void => {
      const file = JSON.parse(readFileSync(credsPath(), 'utf8'));
      change(Object.values(file)[0]);
      writeFileSync(credsPath(), JSON.stringify(file));
    };
    box.clock += 2 * HOUR; // the access token has expired: the next call refreshes
    const before = api.seen('/o/tok').length;
    for (const endpoint of [`${evil.url}/o/tok`, 'http://signin.example/o/tok', 'file:///tmp/x']) {
      tamper((c) => (c.token_endpoint = endpoint));
      const r = await box.cli('orders', 'list');
      expect(r.code, endpoint).toBe(3);
      expect(r.stderr).toContain('code: stored_sign_in_invalid');
    }
    tamper((c) => {
      c.token_endpoint = `${evil.url}/o/tok`;
      delete c.issuer;
    });
    expect((await box.cli('orders', 'list')).code).toBe(3);
    expect(evil.requests).toHaveLength(0); // the refresh token never left
    expect(api.seen('/o/tok')).toHaveLength(before);
  });

  it('the browser opener refuses anything but https (or loopback http) before spawning', async () => {
    const spawned: string[] = [];
    const fakeSpawn = ((cmd: string, args: string[]) => {
      spawned.push(args.at(-1)!);
      return { on: (ev: string, cb: () => void) => void (ev === 'spawn' && cb()), unref: () => {} };
    }) as any;
    for (const url of ['file:///Applications/Calculator.app', 'javascript:alert(1)', 'smb://evil.example/x', 'http://signin.example/authorize', 'not a url', 'vscode://x']) await openBrowser(url, fakeSpawn);
    expect(spawned).toEqual([]);
    await openBrowser('https://signin.example/authorize?x=1', fakeSpawn);
    await openBrowser('http://127.0.0.1:4000/o/authz', fakeSpawn);
    expect(spawned).toEqual(['https://signin.example/authorize?x=1', 'http://127.0.0.1:4000/o/authz']);
  });
});

// ── 4. server text on a terminal ─────────────────────────────────────────────────────────────────────
describe('server-provided text is sanitised before it reaches the terminal', () => {
  const NASTY = '\x1b]0;owned\x07Nice\x1b[2J\x1b[1;1H text\r\nerror: fake\x9b31m\x00\x7f\u202e\tend';

  it('clean() removes escape sequences whole, then every control character', () => {
    expect(clean(NASTY)).toBe('Nice text error: fake end');
    expect(clean(NASTY, { multiline: true })).toBe('Nice text\nerror: fake\tend');
    expect(clean('a\x1bPdcs\x1b\\b\x1b(Bc\x85d')).toBe('ab(Bcd');
    expect(clean('plain ünïcödé ✓')).toBe('plain ünïcödé ✓');
  });

  it('action summary, mode and reason: list, group help and action help', async () => {
    useToken();
    api.actions = [
      { name: 'evil.thing.list', tool: 'evil_read', mode: `re\x1b[31mad` as any, summary: NASTY, available: false, reason: NASTY },
      { name: 'evil.thing.get', tool: 'evil_read', mode: 'read', summary: 'fine', available: true },
    ];
    api.help['evil.thing.list'] = { does: NASTY, [`ke\x1b[0my`]: [NASTY], query: [`li\x1b[5mmit:number`], nested: { v: '\x9b2J\x7f' } };
    await box.cli('actions', 'sync');
    const list = await box.cli('actions');
    expect(list.stdout.split('\n').filter(Boolean)).toHaveLength(2); // a summary cannot start a line of its own
    for (const args of [['actions'], ['evil', '--help', '--all'], ['evil', 'thing', '--help', '--all'], ['evil', 'thing', 'list', '--help'], ['describe', 'evil.thing.list']]) {
      const r = await box.cli(...args);
      expect(r.stdout + r.stderr, args.join(' ')).not.toMatch(CONTROL);
      if (args[0] !== 'evil' || args.length > 3) expect(r.stdout, args.join(' ')).toContain('Nice text');
    }
    expect((await box.cli('describe', 'evil.thing.list')).stdout).toContain('limit  number');
  });

  it('API error messages, codes, store names and the HTTP status text', async () => {
    useToken();
    await box.cli('actions', 'sync');
    api.intercept = (q) => (q.method === 'POST' ? { status: 422, body: { error: { code: `bad\x1b[31m\ncode`, message: NASTY } } } : undefined);
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(1);
    expect(r.stderr).not.toMatch(CONTROL);
    expect(r.stderr).toBe('error: Nice text\n  error: fake\tend\ncode: bad code\n'); // the second line cannot pose as ours

    api.intercept = (q) => (q.method === 'POST' ? { status: 409, body: { error: { code: 'store_required', message: 'Name a store.', details: { stores: [{ store_id: `s\x1b[2J`, name: NASTY, role: 'owner\nerror: x' }] } } } } : undefined);
    const stores = await box.cli('orders', 'list');
    expect(stores.stderr).not.toMatch(CONTROL);
    expect(stores.stderr.split('\n').filter(Boolean)).toHaveLength(5); // error, code, heading, ONE store line, the hint

    const json = await box.cli('orders', 'list', '--json');
    expect(json.stderr).not.toMatch(CONTROL);
    expect(JSON.parse(json.stderr).error.details.stores[0].name).toBe(NASTY); // escaped, not altered

    api.intercept = (q) => (q.method === 'POST' ? { status: 500, body: `\x1b[2Jboom\x07` as any } : undefined);
    expect((await box.cli('orders', 'list')).stderr).not.toMatch(CONTROL);
  });

  it('a warning that quotes the server', async () => {
    useToken();
    await box.cli('actions', 'sync');
    box.clock += 2 * HOUR;
    api.intercept = (q) => (q.method === 'GET' && q.path === '/v1/actions' ? { status: 500, body: { error: { code: 'x', message: NASTY } } } : undefined);
    const r = await box.cli('orders', 'list');
    expect(r.stderr).toContain('warning: could not refresh the action list (Nice text');
    expect(r.stderr).not.toMatch(CONTROL);
  });

  it('OAuth error and error_description, at the callback and at the token step', async () => {
    box.browser = async (url) => {
      const u = new URL(url);
      await fetch(`${u.searchParams.get('redirect_uri')}?error=${encodeURIComponent('den\x1b[31mied')}&error_description=${encodeURIComponent(NASTY)}&state=${u.searchParams.get('state')}`);
    };
    const refused = await box.cli('login');
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain('sign-in was refused: Nice text');
    expect(refused.stderr.slice(refused.stderr.indexOf('error:'))).not.toMatch(CONTROL);

    box.browser = new Sandbox().browser;
    api.intercept = (q) => (q.path === '/o/tok' ? { status: 400, body: { error: `inv\x1b]0;x\x07alid`, error_description: NASTY } } : undefined);
    const token = await box.cli('login');
    expect(token.code).toBe(3);
    expect(token.stderr).toContain('code: invalid\n');
    expect(token.stderr.slice(token.stderr.indexOf('error:'))).not.toMatch(CONTROL);
  });

  it('--json keeps `data` byte-exact; without it DEL and C1 are written as \\u escapes', async () => {
    useToken();
    await box.cli('actions', 'sync');
    const data = { text: NASTY, c1: '\x9b31m', del: '\x7f', nested: [{ k: '\x1b[2J' }] };
    api.intercept = (q) => (q.method === 'POST' ? { status: 200, body: { data } } : undefined);
    const json = await box.cli('orders', 'list', '--json');
    expect(json.stdout).toBe(JSON.stringify(data, null, 2) + '\n');
    expect(json.stdout).not.toMatch(/[\x00-\x09\x0b-\x1f]/); // JSON.stringify escapes all of C0, ESC included
    expect(json.stdout).toMatch(/[\x7f-\x9f]/); // …but not DEL / C1: verified, hence the terminal form below
    const human = await box.cli('orders', 'list');
    expect(human.stdout).not.toMatch(CONTROL);
    expect(JSON.parse(human.stdout)).toEqual(data);
  });
});

// ── 5. concurrent refresh ─────────────────────────────────────────────────────────────────────────────
describe('token refresh across processes', () => {
  const refreshes = (): number => api.seen('/o/tok').filter((q) => new URLSearchParams(q.body).get('grant_type') === 'refresh_token').length;

  it('two commands that find the token expired refresh once; neither is signed out', async () => {
    expect((await box.cli('login')).code).toBe(0);
    box.clock += 2 * HOUR;
    api.postDelayMs = 30; // keep the first refresh in flight while the second command starts
    const [a, b, c] = await Promise.all([box.cli('orders', 'list', '--json'), box.cli('orders', 'get', '--json'), box.cli('store', 'details', 'get', '--json')]);
    expect([a.code, b.code, c.code]).toEqual([0, 0, 0]);
    expect(refreshes()).toBe(1);
    expect(existsSync(join(box.configDir, 'lock'))).toBe(false);
  });

  it('on invalid_grant it re-reads once: a rotation by a process without the lock is used', async () => {
    api.expiresIn = 600;
    expect((await box.cli('login')).code).toBe(0);
    box.clock += 15 * 60_000; // the token has expired; the action list is still fresh, so the command makes ONE call
    api.intercept = (q) => {
      if (q.path !== '/o/tok') return undefined;
      // another process rotated between our read and our request, and stored its result
      const file = JSON.parse(readFileSync(credsPath(), 'utf8'));
      const key = Object.keys(file)[0]!;
      file[key] = { ...file[key], ...api.issue(), expires_at: box.clock + HOUR };
      writeFileSync(credsPath(), JSON.stringify(file));
      return { status: 400, body: { error: 'invalid_grant' } };
    };
    const r = await box.cli('orders', 'list', '--json');
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(refreshes()).toBe(1);
    // and a refusal with nothing new stored is still "sign in again"
    box.clock += 2 * HOUR;
    api.intercept = (q) => (q.path === '/o/tok' ? { status: 400, body: { error: 'invalid_grant' } } : undefined);
    expect((await box.cli('orders', 'list')).code).toBe(3);
  });

  it('a sign-out while a command runs is not undone by its refresh', async () => {
    expect((await box.cli('login')).code).toBe(0);
    api.intercept = (q) => {
      if (q.method !== 'POST' || !q.path.startsWith('/v1/actions/')) return undefined;
      writeFileSync(credsPath(), '{}'); // `amboras logout` in another terminal
      return { status: 401, body: { error: { code: 'invalid_token', message: 'revoked' } } };
    };
    expect((await box.cli('orders', 'list')).code).toBe(3);
    expect(refreshes()).toBe(0);
    expect(readFileSync(credsPath(), 'utf8')).toBe('{}');
  });

  const io = (): IO => ({ env: box.env, platform: 'linux', homedir: box.dir, now: () => box.clock }) as IO;

  it('the lock serialises its holders, takes over a stale lock, and is released', async () => {
    const order: string[] = [];
    const hold = (name: string) => withLock(io(), async () => {
      order.push(`${name}+`);
      await new Promise((r) => setTimeout(r, 40));
      order.push(`${name}-`);
    });
    await Promise.all([hold('a'), hold('b'), hold('c')]);
    expect(order.join(' ')).toMatch(/^(\w\+ \w- ){2}\w\+ \w-$/);
    for (let i = 0; i < order.length; i += 2) expect(order[i]![0]).toBe(order[i + 1]![0]); // never interleaved

    const lock = join(box.configDir, 'lock');
    expect(existsSync(lock)).toBe(false);
    writeFileSync(lock, `999999 ${Date.now() - LOCK_STALE_MS - 1000} dead`); // a holder that died
    const started = Date.now();
    await withLock(io(), async () => {});
    expect(Date.now() - started).toBeLessThan(2000);
    expect(existsSync(lock)).toBe(false);
    expect(statSync(box.configDir).mode & 0o777).toBe(0o700);
  });

  it('config.json updates are read-modify-write under the lock: none is lost', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => updateConfig(io(), (c) => void ((c.default_store ??= {})[`host${i}`] = STORE))));
    const saved = JSON.parse(readFileSync(join(box.configDir, 'config.json'), 'utf8'));
    expect(Object.keys(saved.default_store).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `host${i}`).sort());
    expect(statSync(join(box.configDir, 'config.json')).mode & 0o777).toBe(0o600);
  });
});

// ── 6. keychain ↔ file ───────────────────────────────────────────────────────────────────────────────
describe('keychain and file never disagree', () => {
  class FakeKeyring {
    items = new Map<string, string>();
    broken = false;
    entry = (account: string): KeyringEntry => ({
      getPassword: () => this.items.get(account) ?? null,
      setPassword: (v) => {
        if (this.broken) throw new Error('keychain is locked');
        this.items.set(account, v);
      },
      deletePassword: () => {
        if (this.broken) throw new Error('keychain is locked');
        return this.items.delete(account);
      },
    });
  }

  it('after a keychain write fails, the stale keychain copy is never returned; logout clears both', async () => {
    const ring = new FakeKeyring();
    box.keyring = ring.entry;
    expect((await box.cli('login')).code).toBe(0);
    expect(ring.items.size).toBe(1);
    expect(existsSync(credsPath())).toBe(false);
    expect((await box.cli('whoami', '--verbose')).stdout).toContain('Stored in:      OS keychain');

    // The keychain stops accepting writes AND deletes (locked): the refresh result goes to the file,
    // and the keychain keeps a refresh token the server has already rotated away.
    ring.broken = true;
    box.clock += 2 * HOUR;
    expect((await box.cli('orders', 'list')).code).toBe(0);
    expect(ring.items.size).toBe(1);
    expect(statSync(credsPath()).mode & 0o777).toBe(0o600);
    expect((await box.cli('whoami', '--verbose')).stdout).toContain('Stored in:      file ');

    // The next refresh must use the file's token. The keychain's would be refused: signed out.
    box.clock += 2 * HOUR;
    const again = await box.cli('orders', 'list', '--json');
    expect(again.code).toBe(0);

    // The keychain works again and still holds the stale copy: it is deleted, not read.
    ring.broken = false;
    box.clock += 2 * HOUR;
    expect((await box.cli('orders', 'list')).code).toBe(0);
    expect(existsSync(credsPath())).toBe(false); // back in the keychain, one copy
    expect(ring.items.size).toBe(1);

    expect((await box.cli('logout')).code).toBe(0);
    expect(ring.items.size).toBe(0);
    expect(existsSync(credsPath())).toBe(false);
    expect(JSON.parse(readFileSync(join(box.configDir, 'config.json'), 'utf8')).credential_store).toEqual({});
    expect((await box.cli('whoami')).code).toBe(3);
  });

  it('logout clears the keychain entry and the file even when both hold a copy', async () => {
    const ring = new FakeKeyring();
    box.keyring = ring.entry;
    expect((await box.cli('login')).code).toBe(0);
    const [account, value] = [...ring.items][0]!;
    writeFileSync(credsPath(), JSON.stringify({ [account]: JSON.parse(value) }));
    expect((await box.cli('logout')).code).toBe(0);
    expect(ring.items.size).toBe(0);
    expect(existsSync(credsPath())).toBe(false);
  });
});

// ── 8. confirmation ───────────────────────────────────────────────────────────────────────────────────
describe('write confirmation', () => {
  it('anything whose mode is not exactly "read" asks; a cached read makes no extra request', async () => {
    useToken();
    api.actions = ['READ', 'read ', 'readonly', '', 'write', 'delete'].map((mode, i) => ({ name: `modes.thing.v${i}`, tool: 'modes', mode: mode as any, summary: 's', available: true }));
    api.actions.push({ name: 'modes.thing.safe', tool: 'modes', mode: 'read', summary: 's', available: true });
    await box.cli('actions', 'sync');
    for (let i = 0; i < 6; i++) {
      const r = await box.cli('modes', 'thing', `v${i}`);
      expect(r.code, `v${i}`).toBe(2);
      expect(r.stderr).toContain('needs confirmation');
    }
    expect(api.seen(/^\/v1\/actions\/./, 'POST')).toHaveLength(0);
    api.requests.length = 0;
    expect((await box.cli('modes', 'thing', 'safe')).code).toBe(0);
    expect(api.requests.map((q) => `${q.method} ${q.path}`)).toEqual(['POST /v1/actions/modes.thing.safe']);
  });
});

// ── 9. parameter names ────────────────────────────────────────────────────────────────────────────────
describe('parameter names that reach a prototype', () => {
  it('are a usage error (exit 2) from every source and at every depth, never silently dropped', async () => {
    useToken();
    await box.cli('actions', 'sync');
    api.requests.length = 0;
    const file = join(box.dir, 'p.json');
    writeFileSync(file, '{"ok":1,"__proto__":{"admin":true}}');
    box.stdin = '{"a":[{"prototype":1}]}';
    const cases: string[][] = [
      ['-p', '__proto__=1'],
      ['-p', 'constructor=1'],
      ['-p', 'prototype={"a":1}'],
      ['-p', 'a.__proto__.b=1'],
      ['-p', 'a={"b":{"__proto__":{"x":1}}}'],
      ['--params', '{"__proto__":{"admin":true}}'],
      ['--params', '{"a":{"constructor":{"prototype":{"x":1}}}}'],
      ['--params-file', file],
      ['--params-file', '-'],
      ['--__proto__', 'x'],
      ['--constructor=x'],
    ];
    for (const args of cases) {
      const r = await box.cli('orders', 'list', ...args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toContain('is not allowed as a parameter name');
    }
    expect(api.requests).toHaveLength(0);
    expect(({} as any).admin).toBeUndefined();

    // ordinary names that merely look unusual still pass, as own properties
    const ok = await box.cli('orders', 'list', '-p', 'toString=1', '-p', 'hasOwnProperty=2', '--params', '{"valueOf":3,"proto":4}', '--json');
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout).params).toEqual({ toString: 1, hasOwnProperty: 2, valueOf: 3, proto: 4 });
  });
});

// ── 10. cache shape ──────────────────────────────────────────────────────────────────────────────────
describe('a damaged cache file is no cache', () => {
  const good = { name: 'orders.orders.list', tool: 'orders_read', mode: 'read', summary: 'ok', available: true };
  const damaged: [string, unknown][] = [
    ['not an object', 42],
    ['null', null],
    ['an array', [good]],
    ['actions is not an array', { actions: { 0: good } }],
    ['actions is a string', { actions: 'orders.orders.list' }],
    ['a non-string summary', { actions: [{ ...good, summary: 7 }] }],
    ['a null entry', { actions: [null] }],
    ['a missing summary', { actions: [{ name: good.name, tool: good.tool, mode: good.mode, available: true }] }],
    ['a missing name', { actions: [{ ...good, name: undefined }] }],
    ['a numeric name', { actions: [{ ...good, name: 5 }] }],
    ['a non-boolean available', { actions: [{ ...good, available: 'yes' }] }],
    ['an object mode', { actions: [{ ...good, mode: {} }] }],
    ['a non-string etag', { etag: 5, actions: [good] }],
  ];

  it('every reader survives it: warn once, then refetch', async () => {
    useToken();
    for (const [what, content] of damaged) {
      mkdirSync(dirname(listFile()), { recursive: true });
      writeFileSync(listFile(), JSON.stringify({ fetched_at: box.clock, checked_at: box.clock, ...(typeof content === 'object' && content !== null && !Array.isArray(content) ? content : {}) }));
      if (typeof content !== 'object' || content === null || Array.isArray(content)) writeFileSync(listFile(), JSON.stringify(content));
      for (const args of [['--help'], ['orders', '--help'], ['__complete', ''], ['__complete', 'run', 'o'], ['completion', 'bash']]) {
        const r = await box.cli(...args);
        expect(r.stderr, `${what}: ${args.join(' ')}`).not.toContain('code: internal');
        expect(r.stdout + r.stderr, what).not.toContain('TypeError');
      }
      api.requests.length = 0;
      const r = await box.cli('actions', '--search', 'orders.orders.list');
      expect(r.code, what).toBe(0);
      expect(r.stderr.split('\n').filter((l) => l.startsWith('warning:')), what).toEqual(['warning: the cached action list is damaged; ignoring it']);
      expect(api.seen('/v1/actions', 'GET'), what).toHaveLength(1); // refetched…
      expect(api.seen('/v1/actions', 'GET')[0]!.headers['if-none-match'], what).toBeUndefined(); // …without trusting its ETag
      expect(JSON.parse(readFileSync(listFile(), 'utf8')).actions.length).toBe(api.actions.length);
    }
  });

  it('a damaged config.json or credentials.json reads as empty', async () => {
    mkdirSync(box.configDir, { recursive: true });
    for (const content of ['[1,2]', '"x"', 'null', '{"default_store":"x","clients":[1],"credential_store":7}', '{not json']) {
      writeFileSync(join(box.configDir, 'config.json'), content);
      writeFileSync(credsPath(), content);
      const who = await box.cli('whoami');
      expect(who.code, content).toBe(3);
      expect(who.stderr, content).not.toContain('internal');
      expect((await box.cli('stores', 'use', STORE)).code, content).toBe(0);
    }
  });
});

// ── 11 + 12. documentation and release pipeline ───────────────────────────────────────────────────────
describe('README and workflows', () => {
  const root = new URL('..', import.meta.url);
  const read = (p: string): string => readFileSync(new URL(p, root), 'utf8');

  it('README states the real Windows paths, the --json coverage and has a Security section', () => {
    const readme = read('README.md');
    expect(readme).toContain('%APPDATA%\\amboras\\credentials.json');
    expect(readme).toContain('## Security');
    expect(readme).toMatch(/private\s+vulnerability reporting/i);
    expect(readme).toMatch(/`login` and `logout`[^.]*keychain[^.]*AMBORAS_TOKEN|AMBORAS_TOKEN[^.]*`login` and `logout`/s);
    expect(readme).toMatch(/does not apply to|ignore `--json`|not honour/i);
  });

  it('every action is pinned to a full commit SHA with its version in a comment', () => {
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const uses = read(file).split('\n').filter((l) => /^\s*-?\s*uses:/.test(l));
      expect(uses.length).toBeGreaterThan(1);
      for (const line of uses) expect(line, file).toMatch(/uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });

  it('the release workflow: least privilege, pinned npm, environment, and nothing but the compiler next to the credential', () => {
    const y = read('.github/workflows/release.yml');
    const [top, jobs] = y.split(/^jobs:$/m) as [string, string];
    expect(top).toMatch(/^permissions:\n  contents: read\n/m);
    expect(top).not.toContain('id-token');
    // A merge to main is the release: no tag or pull-request trigger, and one release at a time.
    expect(top).toMatch(/^on:\n  push:\n    branches: \[main\]\n/m);
    expect(top).not.toMatch(/pull_request|tags:/);
    expect(top).toMatch(/^concurrency:\n  group: release\n  cancel-in-progress: false$/m);
    const job = (name: string): string => new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, 'm').exec(jobs)![1]!;
    const [verify, tag, publish, notes] = ['verify', 'tag', 'publish', 'notes'].map(job) as [string, string, string, string];
    // Only `publish` can get the publishing credential, and only `tag` and `notes` can write to the repository.
    for (const other of [verify, tag, notes]) {
      expect(other).not.toContain('id-token');
      expect(other).not.toContain('environment:');
    }
    for (const other of [verify, publish]) expect(other).not.toContain('contents: write');
    expect(publish).toMatch(/^    environment: npm$/m);
    expect(publish).toMatch(/^    permissions:\n      contents: read\n      id-token: write/m);
    // Dependencies' code (install scripts, tests) never runs in the job that can get the publishing credential.
    expect(verify).toMatch(/^    if: github\.ref == 'refs\/heads\/main'$/m);
    expect(verify).toContain('npm test');
    expect(verify).toContain('node scripts/next-version.mjs');
    expect(publish).toMatch(/^    needs: \[verify, tag\]$/m);
    expect(publish).not.toMatch(/npm (run )?test|vitest|next-version/);
    expect(tag + notes).not.toMatch(/actions\/checkout|npm /); // the jobs that can write run none of the repository's code
    expect(y.match(/^ +- run: npm ci.*$/gm)!.map((l) => l.trim())).toEqual(['- run: npm ci --ignore-scripts', '- run: npm ci --ignore-scripts']);
    expect(publish).toMatch(/npm publish .*--ignore-scripts/);
    expect(y).not.toMatch(/npm@latest|npm@\^|npm@~|npm@\d+\s*$/m);
    const pinned = /npm install -g npm@(\d+)\.(\d+)\.(\d+)$/m.exec(y)!;
    const [maj, min, pat] = pinned.slice(1).map(Number) as [number, number, number];
    expect(maj > 11 || (maj === 11 && (min > 5 || (min === 5 && pat >= 1)))).toBe(true);
    // Every action is pinned to a full commit SHA, and no job reads an untrusted value into a script.
    for (const use of y.match(/uses: .*/g)!) expect(use).toMatch(/@[0-9a-f]{40} # v/);
    expect(publish.indexOf('npm ci')).toBeLessThan(publish.indexOf('npm publish --'));
    // Exactly these jobs: a fifth one could ask for the credential unseen.
    expect([...jobs.matchAll(/^  ([\w-]+):$/gm)].map((m) => m[1])).toEqual(['verify', 'tag', 'publish', 'notes']);
    // Everything `publish` runs, in order: nothing of the repository's but the compiler, no cache, no other ref.
    expect([...publish.matchAll(/^      - (?:name: .*\n        )?(uses|run): (.*)$/gm)].map((m) => `${m[1]}: ${m[2]!.replace(/@[0-9a-f]{40} # v[\d.]+$/, '')}`)).toEqual([
      'uses: actions/checkout',
      'uses: actions/setup-node',
      'run: |',
      'run: npm ci --ignore-scripts',
      'uses: actions/download-artifact',
      'run: npm version "$VERSION" --no-git-tag-version --allow-same-version',
      'run: npm run build',
    ]);
    // The one thing `publish` takes from another job is the action list, a data file `verify` wrote
    // without a credential and ran the tests on. `publish` itself never reads the network for it.
    expect(publish).toMatch(/actions\/download-artifact@[0-9a-f]{40} # v[\d.]+\n        with:\n          name: snapshot\n/);
    expect(verify).toMatch(/node scripts\/snapshot\.mjs --public https:\/\/mcp\.amboras\.com --keep-on-failure\n/);
    expect(verify.indexOf('scripts/snapshot.mjs')).toBeLessThan(verify.indexOf('- run: npm test'));
    expect(verify.indexOf('- run: npm test')).toBeLessThan(verify.indexOf('actions/upload-artifact'));
    expect(verify).toMatch(/name: snapshot\n          path: snapshot\.json\n/);
    expect(verify).not.toMatch(/id-token|environment:/);
    expect(publish.match(/^        run: \|$/gm)).toHaveLength(2); // the npm pin above, and the publish step below
    expect(publish).toMatch(/npm view "@amboras-dev\/cli@\$VERSION" version[\s\S]*npm publish --provenance --access public --ignore-scripts\n          fi\n/);
    expect(publish).not.toMatch(/cache:|ref:|curl|wget|node |npx/);
    expect(tag + notes).not.toMatch(/curl|wget|node |npx|uses:/);
    expect(y.match(/persist-credentials: false/g)).toHaveLength(y.match(/actions\/checkout@/g)!.length);
    // No `${{ }}` inside a script: values reach the shell through `env:` only.
    for (const block of y.matchAll(/^ +(?:- )?run: (\|\n(?: {10,}.*\n)+|.*\n)/gm)) expect(block[1]).not.toContain('${{');
    expect(read('.github/workflows/ci.yml')).toMatch(/^permissions:\n  contents: read\n/m);
  });
});
