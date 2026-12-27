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
 * duration to stderr. Bodies are never logged, and Authorization is always masked. Every verbose
 * line goes through `clean()`: URLs and header values can come from the server (discovery, an ETag).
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
  const verbose = (line: string): void => {
    if (ctx.flags.verbose) ctx.io.err(clean(line) + '\n');
  };
  verbose(`> ${req.method} ${req.url}`);
  for (const [k, v] of Object.entries(headers)) verbose(`> ${k}: ${maskHeader(k, v)}`);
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
    // Never the error's own message: when a header value is refused, the runtime quotes the value
    // (an Authorization header included). Only a fixed text and the system error code are shown.
    const err = e as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    const host = safeHost(req.url);
    const code = [err?.cause?.code, err?.code].find((c): c is string => typeof c === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(c));
    const why = timedOut ? `timed out after ${+(timeoutMs / 1000).toFixed(1)} s` : (code ?? 'the request could not be sent');
    verbose(`< network error: ${why}`);
    throw new CliError(EXIT.NETWORK, timedOut ? 'timeout' : 'network', `cannot reach ${host}: ${why}`);
  }
  verbose(`< ${res.status} ${res.statusText} (${ctx.io.now() - started} ms)`);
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
