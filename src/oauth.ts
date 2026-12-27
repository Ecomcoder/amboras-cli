import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CliError, EXIT } from './errors.js';
import { http } from './http.js';
import { note, type Ctx } from './context.js';
import { hostKey } from './paths.js';
import { readConfig, saveCredentials, updateConfig, type Credentials, type OAuthClient, type StorageKind } from './storage.js';

const CLIENT_NAME = 'Amboras CLI';
const LOGIN_WAIT_MS = 5 * 60_000;
const CALLBACK_PATH = '/callback';

interface AuthServer {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  /** From the protected-resource metadata; sent as RFC 8707 `resource` when present. */
  resource?: string;
}

const b64url = (b: Buffer): string => b.toString('base64url');

/** RFC 9728 then RFC 8414. Every endpoint used later comes from here; none is hard-coded. */
export async function discover(ctx: Ctx): Promise<AuthServer> {
  const api = new URL(ctx.flags.apiUrl);
  const apiPath = api.pathname.replace(/\/+$/, '');
  let issuer = api.origin;
  let resource: string | undefined;
  const prm = await http(ctx, { method: 'GET', url: `${api.origin}/.well-known/oauth-protected-resource${apiPath}` });
  if (prm.status === 200 && prm.json && typeof prm.json === 'object') {
    const m = prm.json as { resource?: unknown; authorization_servers?: unknown };
    if (typeof m.resource === 'string') resource = m.resource;
    if (Array.isArray(m.authorization_servers) && typeof m.authorization_servers[0] === 'string') {
      issuer = m.authorization_servers[0];
    }
  }
  const iss = new URL(issuer);
  const issPath = iss.pathname.replace(/\/+$/, '');
  const asm = await http(ctx, { method: 'GET', url: `${iss.origin}/.well-known/oauth-authorization-server${issPath}` });
  const meta = asm.json as Partial<AuthServer> & { code_challenge_methods_supported?: string[] } | undefined;
  if (asm.status !== 200 || !meta?.authorization_endpoint || !meta.token_endpoint) {
    throw new CliError(EXIT.ACTION_FAILED, 'oauth_discovery_failed', `${api.host} does not describe how to sign in (no OAuth metadata)`);
  }
  if (meta.code_challenge_methods_supported && !meta.code_challenge_methods_supported.includes('S256')) {
    throw new CliError(EXIT.ACTION_FAILED, 'oauth_unsupported', 'the sign-in server does not support PKCE S256');
  }
  return {
    authorization_endpoint: meta.authorization_endpoint,
    token_endpoint: meta.token_endpoint,
    registration_endpoint: meta.registration_endpoint,
    resource,
  };
}

function listen(port: number): Promise<Server | undefined> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(undefined));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function register(ctx: Ctx, as: AuthServer, redirectUri: string): Promise<string> {
  if (!as.registration_endpoint) {
    throw new CliError(EXIT.ACTION_FAILED, 'oauth_unsupported', 'the sign-in server does not allow client registration');
  }
  const res = await http(ctx, {
    method: 'POST',
    url: as.registration_endpoint,
    json: {
      client_name: CLIENT_NAME,
      redirect_uris: [redirectUri],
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

function waitForCallback(server: Server, state: string, timeoutMs: number): Promise<Callback> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new CliError(EXIT.AUTH, 'login_timeout', `sign-in was not completed within ${Math.round(timeoutMs / 1000)} s`, { hints: ['Run `amboras login` again.'] })),
      timeoutMs,
    );
    server.on('request', (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404).end();
        return;
      }
      const page = (title: string, body: string): void => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Amboras CLI</title><body style="font-family:system-ui;margin:4rem auto;max-width:28rem"><h1>${title}</h1><p>${body}</p>`);
      };
      clearTimeout(timer);
      if (url.searchParams.get('state') !== state) {
        page('Sign-in failed', 'This response did not come from the sign-in you started. Run <code>amboras login</code> again.');
        reject(new CliError(EXIT.AUTH, 'state_mismatch', 'the sign-in response did not match this sign-in (state check failed)', { hints: ['Run `amboras login` again.'] }));
        return;
      }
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

  // One registration per API host: the redirect URI names a port, so later sign-ins bind that same
  // port. Only when it is taken (or the server's registration endpoint changed) do we register anew.
  const saved = (await readConfig(ctx.io)).clients?.[host];
  let client: OAuthClient | undefined =
    saved && saved.registration_endpoint === as.registration_endpoint ? saved : undefined;
  let server = client ? await listen(client.port) : undefined;
  if (!server) {
    client = undefined;
    server = await listen(0);
    if (!server) throw new CliError(EXIT.ACTION_FAILED, 'no_loopback_port', 'could not open a local port on 127.0.0.1 for the sign-in redirect');
  }
  try {
    const port = (server.address() as AddressInfo).port;
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    if (!client) {
      client = { client_id: await register(ctx, as, redirectUri), port, registration_endpoint: as.registration_endpoint! };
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
        await updateConfig(ctx.io, (cfg) => void delete cfg.clients?.[host]);
      }
      throw new CliError(EXIT.AUTH, tok?.error ?? 'token_exchange_failed', `sign-in failed at the token step: ${tok?.error_description ?? tok?.error ?? `HTTP ${res.status}`}`, { hints: ['Run `amboras login` again.'] });
    }
    const creds = toCredentials(ctx, tok, { client_id: client.client_id, token_endpoint: as.token_endpoint, resource: as.resource });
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
  base: Pick<Credentials, 'client_id' | 'token_endpoint' | 'resource'> & { refresh_token?: string; scope?: string },
): Credentials {
  return {
    ...base,
    access_token: tok.access_token!,
    refresh_token: tok.refresh_token ?? base.refresh_token, // servers may or may not rotate
    expires_at: typeof tok.expires_in === 'number' ? ctx.io.now() + tok.expires_in * 1000 : undefined,
    scope: tok.scope ?? base.scope,
  };
}

/** Exchanges the refresh token. Throws exit 3 when the sign-in can no longer be renewed. */
export async function refresh(ctx: Ctx, creds: Credentials): Promise<Credentials> {
  const expired = (): CliError =>
    new CliError(EXIT.AUTH, 'sign_in_expired', 'your sign-in has expired', { hints: ['Run `amboras login`.'] });
  if (!creds.refresh_token) throw expired();
  const form: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: creds.refresh_token,
    client_id: creds.client_id,
  };
  if (creds.resource) form.resource = creds.resource;
  const res = await http(ctx, { method: 'POST', url: creds.token_endpoint, form });
  const tok = res.json as TokenResponse | undefined;
  if (res.status !== 200 || !tok?.access_token) {
    if (res.status >= 500) {
      throw new CliError(EXIT.ACTION_FAILED, 'refresh_unavailable', `the sign-in server could not renew the sign-in (HTTP ${res.status}); try again`);
    }
    throw expired();
  }
  const next = toCredentials(ctx, tok, creds);
  await saveCredentials(ctx.io, hostKey(ctx.flags.apiUrl), next);
  return next;
}
