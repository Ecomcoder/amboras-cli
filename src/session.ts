import { CliError, EXIT, notSignedIn, type ApiErrorBody } from './errors.js';
import { http, type HttpResponse } from './http.js';
import type { Ctx } from './context.js';
import { hostKey } from './paths.js';
import { loadCredentials, type Credentials, type StorageKind } from './storage.js';

const EXPIRY_SKEW_MS = 30_000;

export const isExpired = (ctx: Ctx, c: Credentials): boolean => c.expires_at !== undefined && c.expires_at - EXPIRY_SKEW_MS <= ctx.io.now();

export type TokenSource = 'env' | StorageKind;

export interface Session {
  token: string;
  source: TokenSource;
  creds?: Credentials;
}

/** The stored sign-in without touching the network (for `whoami`). */
export async function peekSession(ctx: Ctx): Promise<Session | undefined> {
  const envToken = ctx.io.env.AMBORAS_TOKEN;
  if (envToken) return { token: envToken, source: 'env' }; // CI: storage is never touched
  const found = await loadCredentials(ctx.io, hostKey(ctx.flags.apiUrl));
  return found ? { token: found.creds.access_token, source: found.storage, creds: found.creds } : undefined;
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

interface StoreRow {
  store_id?: string;
  name?: string;
  role?: string;
  access?: string;
}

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
    const details = (e.details ?? {}) as { stores?: StoreRow[] };
    const stores = details.stores ?? (e.stores as StoreRow[] | undefined) ?? [];
    if (stores.length) {
      hints.push('This connection serves several stores:');
      for (const s of stores) hints.push(`  ${s.store_id ?? '?'}  ${s.name ?? ''}  (${[s.role, s.access].filter(Boolean).join(', ')})`);
    }
    hints.push('Pass --store <id> (or set AMBORAS_STORE, or run `amboras stores use <id>`).');
  } else if (res.status === 403 && e.code === 'insufficient_scope') {
    const scope = typeof e.scope === 'string' ? e.scope : /scope="([^"]+)"/.exec(res.headers.get('www-authenticate') ?? '')?.[1];
    hints.push('This connection needs more access.', `Run \`amboras login --scope "${scope ?? '<scope>'}"\`.`);
  }
  return new CliError(exit, e.code, message, { body, status: res.status, hints });
}
