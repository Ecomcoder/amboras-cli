import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

const credsPath = (): string => join(box.configDir, 'credentials.json');
const storedCreds = (): any => Object.values(JSON.parse(readFileSync(credsPath(), 'utf8')))[0];

describe('login', () => {
  it('signs in end to end: discovery, registration, PKCE, loopback redirect, token exchange, storage', async () => {
    const r = await box.cli('login');
    expect(r.stderr).toContain('/o/authz?');
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^Signed in to 127\.0\.0\.1:\d+\./);

    // dynamic registration as a public native client on a loopback redirect
    const reg = api.seen('/o/reg')[0]!.json;
    expect(reg.client_name).toBe('Amboras CLI');
    expect(reg.token_endpoint_auth_method).toBe('none');
    expect(reg.redirect_uris).toEqual(['http://127.0.0.1/callback']); // no port: a fresh one is bound per sign-in (RFC 8252 §7.3)

    // the authorize request: PKCE S256, state, and the RFC 8707 resource from the metadata
    const authz = new URL(box.opened[0]!);
    expect(authz.pathname).toBe('/o/authz'); // discovered, not hard-coded
    expect(authz.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authz.searchParams.get('state')).toBeTruthy();
    expect(authz.searchParams.get('resource')).toBe(`${api.url}/mcp`);
    expect(authz.searchParams.has('scope')).toBe(false);

    const tok = new URLSearchParams(api.seen('/o/tok')[0]!.body);
    expect(tok.get('grant_type')).toBe('authorization_code');
    expect(tok.get('code_verifier')).toBeTruthy();
    expect(tok.get('resource')).toBe(`${api.url}/mcp`);

    // stored in a 0600 file (the keychain is disabled in tests)
    expect(statSync(credsPath()).mode & 0o777).toBe(0o600);
    expect(api.accessTokens.has(storedCreds().access_token)).toBe(true);

    // the action list was fetched, and the stored token works
    expect(api.seen('/v1/actions', 'GET')).toHaveLength(1);
    const run = await box.cli('orders', 'list', '--json');
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout).ran).toBe('orders.orders.list');
  });

  it('registers the client once per API host and reuses it', async () => {
    expect((await box.cli('login')).code).toBe(0);
    expect((await box.cli('login')).code).toBe(0);
    expect(api.seen('/o/reg')).toHaveLength(1);
    expect(api.seen('/o/tok')).toHaveLength(2);
  });

  it('adds --scope to the authorize request', async () => {
    expect((await box.cli('login', '--scope', 'orders:write products:read')).code).toBe(0);
    expect(new URL(box.opened[0]!).searchParams.get('scope')).toBe('orders:write products:read');
  });

  it('--no-browser prints the URL and does not open a browser', async () => {
    let stderrSoFar = '';
    const done = box.cli('login', '--no-browser');
    // act as the user: read the printed URL and visit it by hand
    for (let i = 0; i < 200 && !/\/o\/authz\?\S+/.test(stderrSoFar); i++) {
      await new Promise((r) => setTimeout(r, 10));
      stderrSoFar = box.transcript;
    }
    const url = /http:\/\/\S+\/o\/authz\?\S+/.exec(stderrSoFar)![0];
    const res = await fetch(url, { redirect: 'manual' });
    await fetch(res.headers.get('location')!);
    expect((await done).code).toBe(0);
    expect(box.opened).toHaveLength(0);
  });

  it('a callback whose state does not match is ignored: it neither completes nor aborts the sign-in', async () => {
    const answers: number[] = [];
    box.browser = async (url) => {
      const res = await fetch(url, { redirect: 'manual' });
      const real = new URL(res.headers.get('location')!);
      const forged = new URL(real);
      forged.searchParams.set('state', 'forged');
      const denied = new URL(real.origin + real.pathname + '?error=access_denied&state=forged');
      const noState = new URL(real.origin + real.pathname + '?code=stolen');
      for (const u of [forged, denied, noState]) answers.push((await fetch(u)).status);
      answers.push((await fetch(real, { method: 'POST' })).status); // right state, wrong method
      answers.push((await fetch(real.origin + '/elsewhere' + real.search)).status);
      expect(existsSync(credsPath())).toBe(false); // still waiting
      answers.push((await fetch(real)).status);
    };
    const r = await box.cli('login');
    expect(answers).toEqual([400, 400, 400, 404, 404, 200]);
    expect(r.code).toBe(0);
    expect(existsSync(credsPath())).toBe(true);
  });

  it('with only forged callbacks the sign-in times out; it is never failed by them', async () => {
    box.browser = async (url) => {
      const redirect = new URL(url).searchParams.get('redirect_uri')!;
      await fetch(`${redirect}?error=access_denied&error_description=gotcha&state=forged`);
    };
    const r = await box.cli('login', '--timeout', '0.3');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('code: login_timeout');
    expect(r.stderr).not.toContain('gotcha');
  });

  it('binds a fresh loopback port for every sign-in', async () => {
    await box.cli('login');
    await box.cli('login');
    const ports = box.opened.map((u) => new URL(new URL(u).searchParams.get('redirect_uri')!).port);
    expect(ports[0]).not.toBe(ports[1]);
    expect(api.seen('/o/reg')).toHaveLength(1);
  });

  it('gives up when the sign-in is not completed in time (exit 3)', async () => {
    box.browser = async () => {};
    const r = await box.cli('login', '--timeout', '0.2');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('code: login_timeout');
  });

  it('reports a refused sign-in', async () => {
    box.browser = async (url) => {
      const u = new URL(url);
      await fetch(`${u.searchParams.get('redirect_uri')}?error=access_denied&error_description=No+thanks&state=${u.searchParams.get('state')}`);
    };
    const r = await box.cli('login');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('No thanks');
  });
});

describe('token refresh', () => {
  it('refreshes once when a call answers 401, then retries the call', async () => {
    await box.cli('login');
    const before = storedCreds();
    api.accessTokens.clear(); // the server revoked the access token
    const r = await box.cli('orders', 'list', '--json');
    expect(r.code).toBe(0);
    expect(new URLSearchParams(api.seen('/o/tok')[1]!.body).get('grant_type')).toBe('refresh_token');
    expect(api.seen('/v1/actions/orders.orders.list', 'POST')).toHaveLength(2); // 401, then 200
    expect(storedCreds().access_token).not.toBe(before.access_token);
    expect(storedCreds().refresh_token).not.toBe(before.refresh_token); // rotation is stored
  });

  it('refreshes before the call when the access token has expired', async () => {
    await box.cli('login');
    box.clock += 3600_000 - 10_000; // inside the 30 s skew
    api.requests.length = 0;
    const r = await box.cli('store', 'details', 'get', '--json');
    expect(r.code).toBe(0);
    expect(api.seen('/o/tok')).toHaveLength(1);
    expect(api.seen(/^\/v1\/actions\//).every((q) => api.accessTokens.has(q.headers.authorization!.slice(7)))).toBe(true);
  });

  it('says to sign in again when the refresh fails (exit 3)', async () => {
    await box.cli('login');
    api.accessTokens.clear();
    api.refreshTokens.clear();
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('your sign-in has expired');
    expect(r.stderr).toContain('amboras login');
    expect(r.stdout).toBe('');
  });

  it('exits 3 when not signed in at all', async () => {
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('error: not signed in');
    expect(r.stderr).toContain('amboras login');
  });
});

describe('AMBORAS_TOKEN (CI)', () => {
  it('is used as the access token and touches no storage', async () => {
    box.env.AMBORAS_TOKEN = api.issue().access_token;
    const r = await box.cli('orders', 'list', '--json');
    expect(r.code).toBe(0);
    expect(api.seen('/v1/actions/orders.orders.list')[0]!.headers.authorization).toBe(`Bearer ${box.env.AMBORAS_TOKEN}`);
    expect(existsSync(box.configDir)).toBe(false); // no credentials, no config
  });

  it('exits 3 without trying to refresh when the token is rejected', async () => {
    box.env.AMBORAS_TOKEN = 'not-a-valid-token';
    const r = await box.cli('orders', 'list');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('AMBORAS_TOKEN');
    expect(api.seen('/o/tok')).toHaveLength(0);
  });
});

describe('secrets', () => {
  it('never prints a token, even with --verbose', async () => {
    await box.cli('login', '--verbose');
    await box.cli('orders', 'list', '--verbose');
    api.accessTokens.clear(); // force a refresh too
    await box.cli('orders', 'list', '--verbose', '--json');
    await box.cli('whoami', '--verbose');
    await box.cli('whoami', '--verbose', '--json');
    box.env.AMBORAS_TOKEN = api.issue().access_token;
    await box.cli('orders', 'list', '--verbose');
    await box.cli('whoami', '--verbose');

    expect(api.issued.length).toBeGreaterThanOrEqual(6);
    for (const secret of api.issued) expect(box.transcript).not.toContain(secret);
    expect(box.transcript).toContain('> authorization: Bearer ***');
    expect(box.transcript).not.toMatch(/code_verifier|refresh_token=/);
  });
});

describe('whoami / logout', () => {
  it('whoami shows host, state, expiry and default store, and the storage with --verbose', async () => {
    const out = await box.cli('whoami');
    expect(out.code).toBe(3);
    expect(out.stdout).toContain('Signed in:      no');

    await box.cli('login');
    const plain = await box.cli('whoami');
    expect(plain.code).toBe(0);
    expect(plain.stdout).toContain(`API:            ${api.url}`);
    expect(plain.stdout).toContain('Token expires:  2026-01-15T13:00:00.000Z (in 60 min)');
    expect(plain.stdout).toContain('Default store:  none');
    expect(plain.stdout).not.toContain('Stored in');

    const verbose = await box.cli('whoami', '--verbose', '--store', '00000000-0000-4000-8000-000000000051');
    expect(verbose.stdout).toContain(`Stored in:      file ${credsPath()}`);
    expect(verbose.stdout).toContain('Default store:  00000000-0000-4000-8000-000000000051 (--store)');

    const json = JSON.parse((await box.cli('whoami', '--json')).stdout);
    expect(json).toMatchObject({ signed_in: true, token_source: 'stored', token_expires_at: '2026-01-15T13:00:00.000Z' });
  });

  it('logout forgets the sign-in and the cached action list', async () => {
    await box.cli('login');
    expect(existsSync(box.cacheDir)).toBe(true);
    const r = await box.cli('logout');
    expect(r.code).toBe(0);
    expect(existsSync(credsPath())).toBe(false);
    expect((await box.cli('orders', 'list')).code).toBe(3);
    expect((await box.cli('whoami')).code).toBe(3);
  });
});
