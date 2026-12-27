import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CliError, EXIT } from './errors.js';
import { http } from './http.js';
import { note, type Ctx } from './context.js';
import { hostKey, isSecureUrl, sameOrigin } from './paths.js';
import { isExpired } from './session.js';
import { loadCredentials, readConfig, saveCredentials, saveCredentialsLocked, updateConfig, withLock, type Credentials, type OAuthClient, type StorageKind } from './storage.js';

const CLIENT_NAME = 'Amboras CLI';
const LOGIN_WAIT_MS = 5 * 60_000;
const CALLBACK_PATH = '/callback';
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
  return {
    issuer: noSlash(issuer),
    authorization_endpoint: endpoint('authorization_endpoint', true)!,
    token_endpoint: endpoint('token_endpoint', true)!,
    registration_endpoint: endpoint('registration_endpoint', false),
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
 * Waits for THE answer to this sign-in. The port is open to every program and web page on this
 * machine, so anything that is not `GET /callback` carrying this sign-in's `state` is answered
 * (404 / 400) and ignored: it can neither complete nor abort the sign-in. Only a request with the
 * right state is the authorization server's answer, whether that is a code or an error.
 */
function waitForCallback(server: Server, state: string, timeoutMs: number): Promise<Callback> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new CliError(EXIT.AUTH, 'login_timeout', `sign-in was not completed within ${Math.round(timeoutMs / 1000)} s`, { hints: ['Run `amboras login` again.'] })),
      timeoutMs,
    );
    let settled = false;
    server.on('request', (req, res) => {
      const plain = (status: number): void => void res.writeHead(status, { connection: 'close' }).end();
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        return plain(400);
      }
      if (settled || req.method !== 'GET' || url.pathname !== CALLBACK_PATH) return plain(404);
      if (!sameText(url.searchParams.get('state') ?? '', state)) return plain(400);
      settled = true;
      clearTimeout(timer);
      const page = (title: string, body: string): void => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Amboras CLI</title><body style="font-family:system-ui;margin:4rem auto;max-width:28rem"><h1>${title}</h1><p>${body}</p>`);
      };
      const error = url.searchParams.get('error');
      if (error) {
        page('Sign-in failed', 'You can close this tab and return to the terminal.');
        const desc = url.searchParams.get('error_description');
        reject(new CliError(EXIT.AUTH, error, `sign-in was refused: ${desc ?? error}`));
        return;
      }
      const code = url.searchParams.get('code');
      if (!code) {
        page('Sign-in failed', 'The response carried no code.');
        reject(new CliError(EXIT.AUTH, 'no_code', 'the sign-in response carried no authorization code'));
        return;
      }
      page('Signed in', 'You can close this tab and return to the terminal.');
      resolve({ code });
    });
  });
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
    const callback = waitForCallback(server, state, waitMs);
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
    if (res.status !== 200 || !tok?.access_token) {
      if (tok?.error === 'invalid_client') {
        // The server forgot our registration: drop it so the next login registers again.
        await updateConfig(ctx.io, (cfg) => {
          if (cfg.clients) delete cfg.clients[host];
        });
      }
      throw new CliError(EXIT.AUTH, tok?.error ?? 'token_exchange_failed', `sign-in failed at the token step: ${tok?.error_description ?? tok?.error ?? `HTTP ${res.status}`}`, { hints: ['Run `amboras login` again.'] });
    }
    const creds = toCredentials(ctx, tok, { client_id: client.client_id, issuer: as.issuer, token_endpoint: as.token_endpoint, resource: as.resource });
    const storage = await saveCredentials(ctx.io, host, creds);
    return { creds, storage };
  } finally {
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
  base: Pick<Credentials, 'client_id' | 'issuer' | 'token_endpoint' | 'resource'> & { refresh_token?: string; scope?: string },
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
 */
export async function refresh(ctx: Ctx, stale: Credentials): Promise<Credentials> {
  const host = hostKey(ctx.flags.apiUrl);
  const expired = (): CliError =>
    new CliError(EXIT.AUTH, 'sign_in_expired', 'your sign-in has expired', { hints: ['Run `amboras login`.'] });
  return withLock(ctx.io, async () => {
    let creds = stale;
    const stored = (await loadCredentials(ctx.io, host))?.creds;
    if (!stored) throw expired(); // signed out while this command ran: do not bring the sign-in back
    if (rotated(stored, creds)) {
      if (!isExpired(ctx, stored)) return stored;
      creds = stored;
    }
    if (!creds.refresh_token) throw expired();
    // The endpoint was validated at sign-in, but it has been sitting in a file since: check it again
    // before the refresh token is sent to it.
    if (!isSecureUrl(creds.token_endpoint) || !isSecureUrl(creds.issuer) || !sameOrigin(creds.token_endpoint, creds.issuer)) {
      throw new CliError(EXIT.AUTH, 'stored_sign_in_invalid', 'the stored sign-in names a token endpoint that is not on its sign-in server; it was not used', { hints: ['Run `amboras login`.'] });
    }
    const form: Record<string, string> = {
      grant_type: 'refresh_token',
      refresh_token: creds.refresh_token,
      client_id: creds.client_id,
    };
    if (creds.resource) form.resource = creds.resource;
    const res = await http(ctx, { method: 'POST', url: creds.token_endpoint, form, timeoutMs: Math.min(ctx.flags.timeoutMs, REFRESH_TIMEOUT_MS) });
    const tok = res.json as TokenResponse | undefined;
    if (res.status !== 200 || !tok?.access_token) {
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
