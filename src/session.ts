import { CliError, EXIT, notSignedIn, usage, type ApiErrorBody } from './errors.js';
import { http, type HttpResponse } from './http.js';
import type { Ctx } from './context.js';
import { hostKey } from './paths.js';
import { isTokenShape, loadCredentials, type Credentials, type StorageKind } from './storage.js';

const EXPIRY_SKEW_MS = 30_000;

export const isExpired = (ctx: Ctx, c: Credentials): boolean => c.expires_at !== undefined && c.expires_at - EXPIRY_SKEW_MS <= ctx.io.now();

export type TokenSource = 'env' | StorageKind;

export interface Session {
  token: string;
  source: TokenSource;
  creds?: Credentials;
}

/**
 * The stored sign-in without touching the network (for `whoami`). A token is checked here, where
 * it is read, and the error never repeats its value.
 */
export async function peekSession(ctx: Ctx): Promise<Session | undefined> {
  const envToken = ctx.io.env.AMBORAS_TOKEN;
  if (envToken) {
    if (!isTokenShape(envToken)) {
      throw usage('AMBORAS_TOKEN is not a token: it must be printable ASCII with no spaces or line breaks', ['Check how the variable is set (a trailing newline or quotes are a common cause).']);
    }
    return { token: envToken, source: 'env' }; // CI: storage is never touched
  }
  const found = await loadCredentials(ctx.io, hostKey(ctx.flags.apiUrl));
  if (!found) return undefined;
  const invalid = (what: string): CliError => new CliError(EXIT.USAGE, 'stored_sign_in_invalid', `the stored sign-in ${what}; it was not used`, { hints: ['Run `amboras login`.'] });
  if (!isTokenShape(found.creds.access_token)) throw invalid('holds a token that is not printable ASCII without spaces');
  // A sign-in is only ever used for the API base it was made for.
  if (found.creds.api !== undefined && found.creds.api !== ctx.flags.apiUrl) throw invalid('was made for another API');
  return { token: found.creds.access_token, source: found.storage, creds: found.creds };
}

async function currentSession(ctx: Ctx): Promise<Session> {
  const s = await peekSession(ctx);
  if (!s) throw notSignedIn();
  if (s.creds && isExpired(ctx, s.creds)) {
    const { refresh } = await import('./oauth.js');
    const creds = await refresh(ctx, s.creds);
    return { token: creds.access_token, source: s.source, creds };
  }
  return s;
}

export interface ApiRequest {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | undefined>;
  json?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * One authenticated call. Refreshes an expired access token first, and once more when the server
 * answers 401. Returns the response for every status except a final 401; callers decide what a
 * non-2xx means with `apiError`.
 */
export async function api(ctx: Ctx, req: ApiRequest): Promise<HttpResponse> {
  const url = new URL(ctx.flags.apiUrl + req.path);
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
  let session = await currentSession(ctx);
  const send = (): Promise<HttpResponse> =>
    http(ctx, {
      method: req.method,
      url: url.href,
      json: req.json,
      timeoutMs: req.timeoutMs,
      headers: { ...req.headers, authorization: `Bearer ${session.token}` },
    });
  let res = await send();
  if (res.status === 401 && session.creds) {
    const { refresh } = await import('./oauth.js');
    session = { ...session, creds: await refresh(ctx, session.creds) };
    session.token = session.creds!.access_token;
    res = await send();
  }
  if (res.status === 401) {
    const body = errorBody(res);
    throw new CliError(EXIT.AUTH, body.error.code, body.error.message, {
      body,
      status: 401,
      hints: [session.source === 'env' ? 'The token in AMBORAS_TOKEN was not accepted.' : 'Run `amboras login`.'],
    });
  }
  return res;
}

function errorBody(res: HttpResponse): ApiErrorBody {
  const j = res.json as { error?: unknown } | undefined;
  if (j && typeof j.error === 'object' && j.error !== null) {
    const e = j.error as Record<string, unknown>;
    return { error: { ...e, code: String(e.code ?? `http_${res.status}`), message: String(e.message ?? `HTTP ${res.status}`) } };
  }
  const snippet = res.text.trim().slice(0, 200);
  return { error: { code: `http_${res.status}`, message: snippet && !snippet.startsWith('<') ? snippet : `the API answered HTTP ${res.status}` } };
}

const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** One OAuth scope token, as it may be pasted into a shell inside double quotes. */
const SCOPE_TOKEN = /^[A-Za-z0-9._:\/-]{1,128}$/;

/** Turns a non-2xx API answer into the CLI's error: the server's own code and message, plus the exit code. */
export function apiError(res: HttpResponse): CliError {
  const body = errorBody(res);
  const e = body.error;
  const hints: string[] = [];
  let exit: number = EXIT.ACTION_FAILED;
  let message = e.message;
  if (res.status === 429) {
    exit = EXIT.RATE_LIMITED;
    const secs = Number(e.retry_after ?? res.headers.get('retry-after'));
    message = Number.isFinite(secs) && secs > 0 ? `rate limited; retry in ${Math.ceil(secs)} s` : 'rate limited; retry later';
  } else if (res.status === 409 && e.code === 'store_required') {
    exit = EXIT.USAGE;
    // Everything below is the server's: each level is checked, and an entry of the wrong shape is skipped.
    const listed = record(e.details)?.stores ?? e.stores;
    const stores = (Array.isArray(listed) ? listed : []).map(record).filter((s) => s !== undefined && text(s.store_id) !== undefined) as Record<string, unknown>[];
    if (stores.length) {
      hints.push('This connection serves several stores:');
      for (const s of stores) hints.push(`  ${text(s.store_id)}  ${text(s.name) ?? ''}  (${[text(s.role), text(s.access)].filter(Boolean).join(', ')})`);
    }
    hints.push('Pass --store <id> (or set AMBORAS_STORE, or run `amboras stores use <id>`).');
  } else if (res.status === 403 && e.code === 'insufficient_scope') {
    const scope = text(e.scope) ?? /scope="([^"]+)"/.exec(res.headers.get('www-authenticate') ?? '')?.[1];
    // The scope is the server's and this line is made to be copied into a shell: it is repeated
    // only when every scope in it is plainly a scope name.
    const safe = scope !== undefined && scope.split(' ').every((s) => SCOPE_TOKEN.test(s));
    hints.push('This connection needs more access.', `Run \`amboras login --scope "${safe ? scope : '<scope>'}"\`${safe ? '' : ' with the scopes the action needs'}.`);
  }
  return new CliError(exit, e.code, message, { body, status: res.status, hints });
}
