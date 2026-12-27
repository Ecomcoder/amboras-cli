import { CliError, EXIT } from './errors.js';
import type { Ctx } from './context.js';
import { clean } from './io.js';
import { isSecureUrl } from './paths.js';

export interface HttpResponse {
  status: number;
  headers: Headers;
  /** Parsed JSON body, or undefined when there is none / it is not JSON. */
  json: unknown;
  text: string;
}

export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  json?: unknown;
  /** Sent as application/x-www-form-urlencoded (OAuth token requests). */
  form?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * The single place the CLI talks HTTP. --verbose logs the request line, masked headers, status and
 * duration to stderr. Bodies are never logged, and Authorization is always masked.
 */
export async function http(ctx: Ctx, req: HttpRequest): Promise<HttpResponse> {
  // The sink for every URL the CLI requests, discovered or stored: https, or http to this machine.
  if (!isSecureUrl(req.url)) {
    throw new CliError(EXIT.ACTION_FAILED, 'insecure_url', `refusing to send a request to ${safeHost(req.url)}: it is not https`);
  }
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'amboras-cli', ...req.headers };
  let body: string | undefined;
  if (req.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(req.json);
  } else if (req.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(req.form).toString();
  }
  const timeoutMs = req.timeoutMs ?? ctx.flags.timeoutMs;
  const started = ctx.io.now();
  if (ctx.flags.verbose) {
    ctx.io.err(`> ${req.method} ${req.url}\n`);
    for (const [k, v] of Object.entries(headers)) ctx.io.err(`> ${k}: ${maskHeader(k, v)}\n`);
  }
  let res: Response;
  let text: string;
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    const host = safeHost(req.url);
    const why = timedOut
      ? `timed out after ${+(timeoutMs / 1000).toFixed(1)} s`
      : (err.cause?.code ?? err.cause?.message ?? err.message);
    if (ctx.flags.verbose) ctx.io.err(`< network error: ${why}\n`);
    throw new CliError(EXIT.NETWORK, timedOut ? 'timeout' : 'network', `cannot reach ${host}: ${why}`);
  }
  if (ctx.flags.verbose) ctx.io.err(`< ${res.status} ${clean(res.statusText)} (${ctx.io.now() - started} ms)\n`);
  let json: unknown;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, headers: res.headers, json, text };
}

function maskHeader(name: string, value: string): string {
  const n = name.toLowerCase();
  if (n === 'authorization' || n === 'cookie' || n === 'proxy-authorization') {
    const scheme = value.split(' ')[0];
    return value.includes(' ') ? `${scheme} ***` : '***';
  }
  return value;
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the API';
  }
}
