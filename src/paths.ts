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

export function normalizeApiUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`not an http(s) URL: ${raw}`);
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

/** A file-system-safe key for one API host, e.g. `mcp.amboras.com` or `127.0.0.1_4010`. */
export function hostKey(apiUrl: string): string {
  const u = new URL(apiUrl);
  const path = u.pathname.replace(/\/+$/, '');
  return (u.host + path).replace(/[^a-zA-Z0-9.-]+/g, '_');
}

export function storeKey(store: string | undefined): string {
  return store ? store.replace(/[^a-zA-Z0-9.-]+/g, '_') : '_default';
}
