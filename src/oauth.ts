import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CliError, EXIT } from './errors.js';
import { http } from './http.js';
import { note, type Ctx } from './context.js';
import { hostKey, isSecureUrl, sameOrigin } from './paths.js';
import { isExpired } from './session.js';
import { isTokenShape, loadCredentials, readConfig, saveCredentials, saveCredentialsLocked, updateConfig, withLock, type Credentials, type OAuthClient, type StorageKind } from './storage.js';

const CLIENT_NAME = 'Amboras CLI';
const LOGIN_WAIT_MS = 5 * 60_000;
const CALLBACK_PATH = '/callback';
/** Where the browser is sent once the callback is read, so the code does not stay in its address bar or history. */
const DONE_PATH = '/done';
/** How long the listener stays up for the browser to fetch that page after the answer arrived. */
const DONE_WAIT_MS = 2_000;
/** Revocation at sign-out is best effort: it must not make `logout` slow. */
const REVOKE_TIMEOUT_MS = 5_000;
/**
 * Registered once, WITHOUT a port: an authorization server must accept any port on a loopback
 * redirect (RFC 8252 §7.3), so every sign-in binds a fresh ephemeral port instead of a known one.
 */
const REGISTERED_REDIRECT = `http://127.0.0.1${CALLBACK_PATH}`;
/** Shorter than the 30 s after which the lock held around a refresh counts as abandoned. */
const REFRESH_TIMEOUT_MS = 20_000;

interface AuthServer {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  /** RFC 7009. Only kept when it is https (or loopback http) on the issuer's own origin. */
  revocation_endpoint?: string;
  /** RFC 9207: the server says it puts `iss` on every authorization response, so one without it is refused. */
  iss_required: boolean;
  /** From the protected-resource metadata; sent as RFC 8707 `resource` when present. */
  resource?: string;
}

const b64url = (b: Buffer): string => b.toString('base64url');

const noSlash = (u: string): string => u.replace(/\/+$/, '');

/**
 * RFC 9728 then RFC 8414. Every endpoint used later comes from here; none is hard-coded, and none
 * is trusted because a document said so:
 *  - the protected-resource metadata is read from the API origin (redirects are refused);
 *  - the issuer is the API origin, or one that metadata lists, and is https (or loopback http);
 *  - the server metadata's `issuer` must be the URL it was fetched for (RFC 8414 §3.3);
 *  - the authorization, token and registration endpoints must be https (or loopback http) on the
 *    issuer's own origin.
 * A sign-in page or token endpoint anywhere else is how a tampered document steals a sign-in.
 */
export async function discover(ctx: Ctx): Promise<AuthServer> {
  const api = new URL(ctx.flags.apiUrl);
  const apiPath = api.pathname.replace(/\/+$/, '');
  const refuse = (why: string): CliError =>
    new CliError(EXIT.ACTION_FAILED, 'oauth_discovery_invalid', `refusing to sign in: ${why}`, { hints: [`The sign-in metadata of ${api.host} is not consistent. Nothing was sent.`] });
  let issuer = api.origin;
  let listed: string[] = [];
  let resource: string | undefined;
  const prm = await http(ctx, { method: 'GET', url: `${api.origin}/.well-known/oauth-protected-resource${apiPath}` });
  if (prm.status === 200 && prm.json && typeof prm.json === 'object') {
    const m = prm.json as { resource?: unknown; authorization_servers?: unknown };
    if (typeof m.resource === 'string') {
      if (!sameOrigin(m.resource, api)) throw refuse('the API describes a resource on another origin');
      resource = m.resource;
    }
    if (Array.isArray(m.authorization_servers)) listed = m.authorization_servers.filter((x): x is string => typeof x === 'string');
    if (listed[0] !== undefined) issuer = listed[0];
  }
  if (!isSecureUrl(issuer)) throw refuse('the sign-in server is not https');
  if (!sameOrigin(issuer, api) && !listed.includes(issuer)) throw refuse('the sign-in server is neither the API itself nor one the API lists');
  const iss = new URL(issuer);
  if (iss.search || iss.hash || iss.username || iss.password) throw refuse('the sign-in server URL is malformed');
  const issPath = iss.pathname.replace(/\/+$/, '');
  const asm = await http(ctx, { method: 'GET', url: `${iss.origin}/.well-known/oauth-authorization-server${issPath}` });
  const meta = (asm.json && typeof asm.json === 'object' ? asm.json : undefined) as Record<string, unknown> | undefined;
  if (asm.status !== 200 || typeof meta?.authorization_endpoint !== 'string' || typeof meta.token_endpoint !== 'string') {
    throw new CliError(EXIT.ACTION_FAILED, 'oauth_discovery_failed', `${api.host} does not describe how to sign in (no OAuth metadata)`);
  }
  if (typeof meta.issuer !== 'string' || noSlash(meta.issuer) !== noSlash(issuer)) throw refuse('the sign-in server names a different issuer than the one it was asked as');
  const endpoint = (name: string, required: boolean): string | undefined => {
    const v = meta[name];
    if (v === undefined || v === null) {
      if (required) throw refuse(`the sign-in server has no ${name}`);
      return undefined;
    }
    if (typeof v !== 'string' || !isSecureUrl(v) || !sameOrigin(v, iss)) throw refuse(`the ${name} is not an https URL on the sign-in server's own origin`);
    return v;
  };
  const methods = meta.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes('S256')) {
    throw new CliError(EXIT.ACTION_FAILED, 'oauth_unsupported', 'the sign-in server does not support PKCE S256');
  }
  // Optional and only used at sign-out: one that is elsewhere is ignored, it does not block a sign-in.
  const revocation = meta.revocation_endpoint;
  return {
    issuer: noSlash(issuer),
    authorization_endpoint: endpoint('authorization_endpoint', true)!,
    token_endpoint: endpoint('token_endpoint', true)!,
    registration_endpoint: endpoint('registration_endpoint', false),
    revocation_endpoint: typeof revocation === 'string' && isSecureUrl(revocation) && sameOrigin(revocation, iss) ? revocation : undefined,
    iss_required: meta.authorization_response_iss_parameter_supported === true,
    resource,
  };
}

/** A fresh ephemeral port on the loopback interface. */
function listen(): Promise<Server | undefined> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(undefined));
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function register(ctx: Ctx, as: AuthServer): Promise<string> {
  if (!as.registration_endpoint) {
    throw new CliError(EXIT.ACTION_FAILED, 'oauth_unsupported', 'the sign-in server does not allow client registration');
  }
  const res = await http(ctx, {
    method: 'POST',
    url: as.registration_endpoint,
    json: {
      client_name: CLIENT_NAME,
      redirect_uris: [REGISTERED_REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
    },
  });
  const id = (res.json as { client_id?: unknown } | undefined)?.client_id;
  if (res.status >= 300 || typeof id !== 'string') {
    throw new CliError(EXIT.ACTION_FAILED, 'oauth_registration_failed', `could not register the CLI with the sign-in server (HTTP ${res.status})`);
  }
  return id;
}

interface Callback {
  code?: string;
  error?: string;
}

const sameText = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * The two pages the browser ends on. Static: no script, no request to anywhere, and nothing from
 * the request or the server is ever put into them (the details of a failure go to the terminal).
 */
const page = (ok: boolean): string => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Amboras CLI</title>
<style>
:root { color-scheme: light dark; --bg: #f6f6f4; --card: #ffffff; --line: #e4e4e0; --text: #18181b; --muted: #6b6b70; --ok: #15803d; --bad: #b91c1c; }
@media (prefers-color-scheme: dark) { :root { --bg: #111113; --card: #1b1b1f; --line: #2c2c31; --text: #f4f4f5; --muted: #a1a1aa; --ok: #4ade80; --bad: #f87171; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { width: 100%; max-width: 24rem; padding: 2rem 1.75rem; background: var(--card); border: 1px solid var(--line); border-radius: 14px; text-align: center; }
.mark { font-weight: 650; letter-spacing: -0.01em; color: var(--muted); }
svg { display: block; width: 3rem; height: 3rem; margin: 1.5rem auto 1rem; fill: none; stroke: var(${ok ? '--ok' : '--bad'}); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
h1 { margin: 0 0 0.5rem; font-size: 1.35rem; line-height: 1.25; }
p { margin: 0; color: var(--muted); }
</style>
<main>
<div class="mark">Amboras</div>
<svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="21"/>${ok ? '<path d="M15 24.5l6.5 6.5L33.5 18"/>' : '<path d="M17 17l14 14M31 17L17 31"/>'}</svg>
<h1>${ok ? 'You&#39;re signed in' : 'Sign-in didn&#39;t complete'}</h1>
<p>You can close this tab and return to your terminal.</p>
</main>
</html>
`;
const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  connection: 'close',
};

interface Waiting {
  answer: Promise<Callback>;
  /** Resolves once the browser has fetched the closing page, or shortly after the answer when it never does. */
  pageServed(): Promise<void>;
}

/**
 * Waits for THE answer to this sign-in. The port is open to every program and web page on this
 * machine, so anything that is not `GET /callback` carrying this sign-in's `state` is answered
 * (404 / 400) and ignored: it can neither complete nor abort the sign-in. Only a request with the
 * right state is the authorization server's answer, whether that is a code or an error.
 *
 * The answer is read and the browser is redirected to `/done`, which is served once: the
 * authorization code does not stay in the address bar or the history.
 */
function waitForCallback(server: Server, state: string, timeoutMs: number, as: Pick<AuthServer, 'issuer' | 'iss_required'>): Waiting {
  let settled = false;
  let ok = false;
  let pageSent = false;
  let served: () => void = () => {};
  const pageDone = new Promise<void>((r) => (served = r));
  const answer = new Promise<Callback>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new CliError(EXIT.AUTH, 'login_timeout', `sign-in was not completed within ${Math.round(timeoutMs / 1000)} s`, { hints: ['Run `amboras login` again.'] })),
      timeoutMs,
    );
    server.on('request', (req, res) => {
      const plain = (status: number): void => void res.writeHead(status, { connection: 'close' }).end();
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        return plain(400);
      }
      if (settled && !pageSent && req.method === 'GET' && url.pathname === DONE_PATH) {
        pageSent = true;
        res.writeHead(200, PAGE_HEADERS).end(page(ok), served);
        return;
      }
      if (settled || req.method !== 'GET' || url.pathname !== CALLBACK_PATH) return plain(404);
      if (!sameText(url.searchParams.get('state') ?? '', state)) return plain(400);
      settled = true;
      clearTimeout(timer);
      const finish = (failure?: CliError): void => {
        ok = !failure;
        res.writeHead(302, { location: failure ? `${DONE_PATH}?error=1` : DONE_PATH, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' }).end();
        if (failure) reject(failure);
      };
      // RFC 9207: an answer that names its issuer must name the one that was asked, and a server
      // that says it always names it must have done so. Otherwise the answer is another server's.
      const iss = url.searchParams.get('iss');
      if (iss === null ? as.iss_required : noSlash(iss) !== as.issuer) {
        return finish(new CliError(EXIT.AUTH, 'issuer_mismatch', iss === null ? 'the sign-in response does not say which sign-in server it is from; it was not used' : 'the sign-in response is from a different sign-in server than the one that was asked; it was not used', { hints: ['Run `amboras login` again.'] }));
      }
      const error = url.searchParams.get('error');
      if (error) {
        const desc = url.searchParams.get('error_description');
        return finish(new CliError(EXIT.AUTH, error, `sign-in was refused: ${desc ?? error}`));
      }
      const code = url.searchParams.get('code');
      if (!code) return finish(new CliError(EXIT.AUTH, 'no_code', 'the sign-in response carried no authorization code'));
      finish();
      resolve({ code });
    });
  });
  return {
    answer,
    pageServed: () => (settled ? Promise.race([pageDone, new Promise<void>((r) => setTimeout(r, DONE_WAIT_MS).unref())]) : Promise.resolve()),
  };
}

/** Browser sign-in: loopback redirect + PKCE (RFC 8252), dynamic client registration once per API host. */
export async function login(
  ctx: Ctx,
  opts: { scope?: string; noBrowser: boolean },
): Promise<{ creds: Credentials; storage: StorageKind }> {
  const host = hostKey(ctx.flags.apiUrl);
  const as = await discover(ctx);

  // One registration per API host, reused for every sign-in; a fresh loopback port each time.
  const saved = (await readConfig(ctx.io)).clients?.[host];
  let client: OAuthClient | undefined =
    saved && typeof saved.client_id === 'string' && saved.registration_endpoint === as.registration_endpoint && saved.redirect_uri === REGISTERED_REDIRECT
      ? saved
      : undefined;
  const server = await listen();
  if (!server) throw new CliError(EXIT.ACTION_FAILED, 'no_loopback_port', 'could not open a local port on 127.0.0.1 for the sign-in redirect');
  let waiting: Waiting | undefined;
  try {
    const port = (server.address() as AddressInfo).port;
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    if (!client) {
      client = { client_id: await register(ctx, as), registration_endpoint: as.registration_endpoint!, redirect_uri: REGISTERED_REDIRECT };
      const c = client;
      await updateConfig(ctx.io, (cfg) => {
        (cfg.clients ??= {})[host] = c;
      });
    }

    const verifier = b64url(randomBytes(32));
    const state = b64url(randomBytes(16));
    const authorize = new URL(as.authorization_endpoint);
    const q = authorize.searchParams;
    q.set('response_type', 'code');
    q.set('client_id', client.client_id);
    q.set('redirect_uri', redirectUri);
    q.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
    q.set('code_challenge_method', 'S256');
    q.set('state', state);
    if (opts.scope) q.set('scope', opts.scope);
    if (as.resource) q.set('resource', as.resource);

    const waitMs = ctx.flags.timeoutExplicit ? ctx.flags.timeoutMs : LOGIN_WAIT_MS;
    waiting = waitForCallback(server, state, waitMs, as);
    const callback = waiting.answer;
    callback.catch(() => {}); // handled below; avoids an unhandled rejection while the browser opens
    // The URL is the one thing the user must be able to see even with --quiet.
    ctx.io.err(
      opts.noBrowser
        ? `Open this URL in a browser to sign in:\n\n  ${authorize.href}\n\n`
        : `Opening your browser to sign in. If it does not open, visit:\n\n  ${authorize.href}\n\n`,
    );
    if (!opts.noBrowser) await ctx.io.openBrowser(authorize.href);
    note(ctx, 'Waiting for the sign-in to finish…');
    const { code } = await callback;

    const form: Record<string, string> = {
      grant_type: 'authorization_code',
      code: code!,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
    };
    if (as.resource) form.resource = as.resource;
    const res = await http(ctx, { method: 'POST', url: as.token_endpoint, form });
    const tok = res.json as TokenResponse | undefined;
    if (res.status !== 200 || !isTokenShape(tok?.access_token)) {
      if (tok?.error === 'invalid_client') {
        // The server forgot our registration: drop it so the next login registers again.
        await updateConfig(ctx.io, (cfg) => {
          if (cfg.clients) delete cfg.clients[host];
        });
      }
      throw new CliError(EXIT.AUTH, tok?.error ?? 'token_exchange_failed', `sign-in failed at the token step: ${tok?.error_description ?? tok?.error ?? `HTTP ${res.status}`}`, { hints: ['Run `amboras login` again.'] });
    }
    const creds = toCredentials(ctx, tok, { client_id: client.client_id, issuer: as.issuer, token_endpoint: as.token_endpoint, resource: as.resource, api: ctx.flags.apiUrl });
    const storage = await saveCredentials(ctx.io, host, creds);
    return { creds, storage };
  } finally {
    await waiting?.pageServed(); // the browser is on its way to the closing page: let it arrive
    server.close();
    server.closeAllConnections();
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

function toCredentials(
  ctx: Ctx,
  tok: TokenResponse,
  base: Pick<Credentials, 'client_id' | 'issuer' | 'token_endpoint' | 'resource' | 'api'> & { refresh_token?: string; scope?: string },
): Credentials {
  return {
    ...base,
    access_token: tok.access_token!,
    refresh_token: tok.refresh_token ?? base.refresh_token, // servers may or may not rotate
    expires_at: typeof tok.expires_in === 'number' ? ctx.io.now() + tok.expires_in * 1000 : undefined,
    scope: tok.scope ?? base.scope,
  };
}

const rotated = (a: Credentials, b: Credentials): boolean => a.access_token !== b.access_token || a.refresh_token !== b.refresh_token;

/**
 * Renews the sign-in. Throws exit 3 when it can no longer be renewed.
 *
 * Refresh tokens rotate: the server accepts each one once. Two `amboras` processes that both find
 * the access token expired would both send the same refresh token, and the loser would be told
 * `invalid_grant` and declare a perfectly good sign-in dead. So the exchange happens under the
 * lock, and what is stored is read again after the lock is held: if another process has already
 * rotated, its result is used and nothing is sent.
 *
 * The refresh token goes only to the token endpoint that THIS API's sign-in metadata names today,
 * validated by the same rules as at sign-in. What the stored sign-in says about its issuer and
 * endpoint has been sitting in a file: it must agree, or nothing is sent.
 */
export async function refresh(ctx: Ctx, stale: Credentials): Promise<Credentials> {
  const host = hostKey(ctx.flags.apiUrl);
  const expired = (): CliError =>
    new CliError(EXIT.AUTH, 'sign_in_expired', 'your sign-in has expired', { hints: ['Run `amboras login`.'] });
  const invalid = (): CliError =>
    new CliError(EXIT.AUTH, 'stored_sign_in_invalid', 'the stored sign-in names a sign-in server or token endpoint that is not the one of this API; it was not used', { hints: ['Run `amboras login`.'] });
  const boundTo = (c: Credentials, as?: AuthServer): boolean =>
    (c.api === undefined || c.api === ctx.flags.apiUrl) &&
    isSecureUrl(c.token_endpoint) && isSecureUrl(c.issuer) && sameOrigin(c.token_endpoint, c.issuer) &&
    (!as || (noSlash(c.issuer) === as.issuer && c.token_endpoint === as.token_endpoint));
  // Cheap check first, so an edited file is refused without any request; then the metadata, which
  // is read before the lock is taken (it is two requests, and the lock must stay short).
  if (stale.refresh_token && !boundTo(stale)) throw invalid();
  const timeoutMs = Math.min(ctx.flags.timeoutMs, REFRESH_TIMEOUT_MS);
  const as = stale.refresh_token ? await discover({ ...ctx, flags: { ...ctx.flags, timeoutMs } }) : undefined;
  return withLock(ctx.io, async () => {
    let creds = stale;
    const stored = (await loadCredentials(ctx.io, host))?.creds;
    if (!stored) throw expired(); // signed out while this command ran: do not bring the sign-in back
    if (rotated(stored, creds)) {
      if (!isExpired(ctx, stored)) return stored;
      creds = stored;
    }
    if (!creds.refresh_token) throw expired();
    if (!as) throw expired(); // only when this command started without a refresh token: sign in again
    if (!boundTo(creds, as)) throw invalid();
    const form: Record<string, string> = {
      grant_type: 'refresh_token',
      refresh_token: creds.refresh_token,
      client_id: creds.client_id,
    };
    if (creds.resource) form.resource = creds.resource;
    const res = await http(ctx, { method: 'POST', url: as.token_endpoint, form, timeoutMs });
    const tok = res.json as TokenResponse | undefined;
    if (res.status !== 200 || !isTokenShape(tok?.access_token)) {
      if (res.status >= 500) {
        throw new CliError(EXIT.ACTION_FAILED, 'refresh_unavailable', `the sign-in server could not renew the sign-in (HTTP ${res.status}); try again`);
      }
      // Refused (invalid_grant). A process that does not take this lock (an older version) may have
      // rotated in the meantime: look once more before telling the user to sign in again.
      const again = (await loadCredentials(ctx.io, host))?.creds;
      if (again && rotated(again, creds) && !isExpired(ctx, again)) return again;
      throw expired();
    }
    const next = toCredentials(ctx, tok, creds);
    await saveCredentialsLocked(ctx.io, host, next);
    return next;
  });
}

/**
 * RFC 7009, at sign-out. Best effort and quick: the tokens are removed from this machine whatever
 * happens here. Returns `true` when the server took the revocation, `undefined` when it offers
 * none, and otherwise a short reason. The tokens go only to the revocation endpoint that this
 * API's validated sign-in metadata names, on the issuer's own origin, and only when the stored
 * sign-in belongs to that issuer.
 */
export async function revoke(ctx: Ctx, creds: Credentials): Promise<true | undefined | string> {
  const quick: Ctx = { ...ctx, flags: { ...ctx.flags, timeoutMs: Math.min(ctx.flags.timeoutMs, REVOKE_TIMEOUT_MS) } };
  try {
    const as = await discover(quick);
    if (!as.revocation_endpoint) return undefined;
    if ((creds.api !== undefined && creds.api !== ctx.flags.apiUrl) || typeof creds.issuer !== 'string' || noSlash(creds.issuer) !== as.issuer) {
      return 'the stored sign-in is not from this sign-in server';
    }
    // The refresh token first: revoking it ends the whole grant on most servers.
    const tokens: [string, unknown][] = [['refresh_token', creds.refresh_token], ['access_token', creds.access_token]];
    for (const [hint, token] of tokens) {
      if (typeof token !== 'string' || !token) continue;
      const res = await http(quick, { method: 'POST', url: as.revocation_endpoint, form: { token, token_type_hint: hint, client_id: String(creds.client_id) } });
      if (res.status !== 200) return `HTTP ${res.status}`;
    }
    return true;
  } catch (e) {
    if (e instanceof CliError) return e.message;
    throw e;
  }
}
