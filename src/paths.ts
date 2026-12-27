import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { IO } from './io.js';

export const DEFAULT_API_URL = 'https://mcp.amboras.com';

/** `$XDG_CONFIG_HOME/amboras` or `~/.config/amboras`; `%APPDATA%\amboras` on Windows. */
export function configDir(io: IO): string {
  if (io.env.XDG_CONFIG_HOME) return join(io.env.XDG_CONFIG_HOME, 'amboras');
  if (io.platform === 'win32' && io.env.APPDATA) return join(io.env.APPDATA, 'amboras');
  return join(io.homedir, '.config', 'amboras');
}

/** `$XDG_CACHE_HOME/amboras` or `~/.cache/amboras`; `%LOCALAPPDATA%\amboras\Cache` on Windows. */
export function cacheDir(io: IO): string {
  if (io.env.XDG_CACHE_HOME) return join(io.env.XDG_CACHE_HOME, 'amboras');
  if (io.platform === 'win32' && io.env.LOCALAPPDATA) return join(io.env.LOCALAPPDATA, 'amboras', 'Cache');
  return join(io.homedir, '.cache', 'amboras');
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The one transport rule: https, or plain http to this machine only. Every URL the CLI requests,
 * stores as an OAuth endpoint, or hands to the browser passes through here.
 */
export function isSecureUrl(url: URL | string): boolean {
  try {
    const u = new URL(url); // also what a stored, hand-edited value goes through: anything unparseable is "no"
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
  } catch {
    return false;
  }
}

export function sameOrigin(a: URL | string, b: URL | string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export function normalizeApiUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`not an http(s) URL: ${raw}`);
  if (!isSecureUrl(url)) throw new Error(`must be https (plain http is accepted only for localhost, 127.0.0.1 and [::1]): ${raw}`);
  if (url.username || url.password) throw new Error('must not carry a user name or password');
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

/**
 * A file-system-safe key for one API base, from its FULL origin (scheme + host + port), so
 * `http://x:443` and `https://x` never share credentials, a client registration or a cache:
 * `https_mcp.amboras.com_443`, `http_127.0.0.1_4010`. A host made only of `[a-z0-9.-]` cannot
 * contain the separator, so that form is collision-free as it stands; any other host (IPv6, an
 * underscore) or a base path adds a hash of the whole URL, which then carries the uniqueness.
 */
export function hostKey(apiUrl: string): string {
  const u = new URL(apiUrl);
  const scheme = u.protocol.slice(0, -1);
  const port = u.port || (scheme === 'https' ? '443' : '80');
  const path = u.pathname.replace(/\/+$/, '');
  if (/^[a-z0-9.-]+$/.test(u.hostname) && !path) return `${scheme}_${u.hostname}_${port}`;
  const readable = u.hostname.replace(/[^a-z0-9.-]+/g, '-');
  const digest = createHash('sha256').update(`${u.origin}${path}`).digest('hex').slice(0, 16);
  return `${scheme}_${readable}_${port}_${digest}`;
}

const STORE_ID = /^[0-9a-fA-F-]{36}$/;

export const isStoreId = (store: string): boolean => STORE_ID.test(store);

/** The cache directory name of one store: its UUID, or `_default`. Anything else is refused, never rewritten. */
export function storeKey(store: string | undefined): string {
  if (store === undefined || store === '') return '_default';
  if (!isStoreId(store)) throw new Error(`not a store id: ${store}`);
  return store.toLowerCase();
}
