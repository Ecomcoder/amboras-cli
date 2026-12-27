import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT } from './errors.js';
import { note, type Ctx } from './context.js';
import { cacheDir, hostKey, storeKey } from './paths.js';
import { readJson, writeJson } from './storage.js';

export interface Action {
  name: string;
  tool: string;
  mode: string;
  summary: string;
  available: boolean;
  reason?: string;
}

export interface ActionList {
  etag?: string;
  /** When the body was last downloaded (epoch ms). */
  fetched_at: number;
  /** When the server last confirmed it (200 or 304). Revalidation is due an hour after this. */
  checked_at: number;
  store_id?: string | null;
  count: number;
  actions: Action[];
  /** Set when this list is the bundled build-time snapshot, not something this machine fetched. */
  snapshot?: boolean;
}

export const REVALIDATE_AFTER_MS = 60 * 60_000;

const hostDir = (ctx: Ctx): string => join(cacheDir(ctx.io), hostKey(ctx.flags.apiUrl));
const listPath = (ctx: Ctx, store = ctx.flags.store): string => join(hostDir(ctx), storeKey(store), 'actions.json');
const helpPath = (ctx: Ctx, name: string): string =>
  join(hostDir(ctx), storeKey(ctx.flags.store), 'help', `${name.replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`);

/**
 * Build-time snapshot hook (cold-start baseline). A release build may place a `snapshot.json` at the
 * package root: the body of `GET /v1/actions` (`{ store_id, count, actions }`, optionally with
 * `etag`). When present it is used wherever no disk cache exists yet, so help and completion work
 * before the first sign-in. No snapshot ships today; this function is the whole contract.
 */
export async function loadSnapshot(): Promise<ActionList | undefined> {
  try {
    const path = fileURLToPath(new URL('../snapshot.json', import.meta.url));
    const s = JSON.parse(await readFile(path, 'utf8')) as Partial<ActionList>;
    if (!Array.isArray(s.actions)) return undefined;
    return { etag: s.etag, fetched_at: 0, checked_at: 0, store_id: s.store_id ?? null, count: s.actions.length, actions: s.actions, snapshot: true };
  } catch {
    return undefined;
  }
}

/** The cached list for exactly this host + store, or undefined. Disk only. */
export async function readList(ctx: Ctx): Promise<ActionList | undefined> {
  const l = await readJson<ActionList>(listPath(ctx));
  return l && Array.isArray(l.actions) ? l : undefined;
}

/**
 * The list help and completion use. DISK ONLY, never the network: this store's cache, else the
 * host's default-store cache, else any cached store of this host, else the bundled snapshot.
 */
export async function readListForHelp(ctx: Ctx): Promise<ActionList | undefined> {
  const exact = await readList(ctx);
  if (exact) return exact;
  let dirs: string[] = [];
  try {
    dirs = await readdir(hostDir(ctx));
  } catch {
    // no cache for this host
  }
  for (const d of ['_default', ...dirs.filter((x) => x !== '_default').sort()]) {
    if (!dirs.includes(d)) continue;
    const l = await readJson<ActionList>(join(hostDir(ctx), d, 'actions.json'));
    if (l && Array.isArray(l.actions)) return l;
  }
  return loadSnapshot();
}

/** Fetches or revalidates the list. Returns whether the body changed. Throws on any failure. */
export async function syncList(ctx: Ctx, cached?: ActionList): Promise<{ list: ActionList; changed: boolean }> {
  const { api, apiError } = await import('./session.js');
  const res = await api(ctx, {
    method: 'GET',
    path: '/v1/actions',
    query: { store_id: ctx.flags.store },
    headers: cached?.etag && !cached.snapshot ? { 'if-none-match': cached.etag } : undefined,
  });
  const now = ctx.io.now();
  if (res.status === 304 && cached) {
    const list = { ...cached, checked_at: now };
    await writeJson(listPath(ctx), list);
    return { list, changed: false };
  }
  const body = res.json as { store_id?: string | null; actions?: Action[] } | undefined;
  if (res.status !== 200 || !Array.isArray(body?.actions)) throw apiError(res);
  const list: ActionList = {
    etag: res.headers.get('etag') ?? undefined,
    fetched_at: now,
    checked_at: now,
    store_id: body.store_id ?? null,
    count: body.actions.length,
    actions: body.actions,
  };
  await writeJson(listPath(ctx), list);
  return { list, changed: true };
}

/**
 * The list for running things: the disk cache when it was checked within the hour, otherwise one
 * conditional request. Offline or an API error while revalidating: the stale cache plus one stderr
 * line. Nothing cached and nothing reachable: a clear error.
 */
export async function ensureList(ctx: Ctx, opts: { force?: boolean; silent?: boolean } = {}): Promise<ActionList> {
  const cached = await readList(ctx);
  if (cached && !opts.force && ctx.io.now() - cached.checked_at < REVALIDATE_AFTER_MS) return cached;
  try {
    return (await syncList(ctx, cached)).list;
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    if (cached) {
      if (!opts.silent) note(ctx, `warning: could not refresh the action list (${e.message}); using the copy cached ${age(ctx.io.now() - cached.fetched_at)} ago`);
      return cached;
    }
    if (e.exitCode === EXIT.NETWORK) {
      const snap = await loadSnapshot();
      if (snap) {
        note(ctx, `warning: could not fetch the action list (${e.message}); using the list bundled with this version`);
        return snap;
      }
      throw new CliError(EXIT.NETWORK, e.code, `${e.message}, and no action list is cached yet`, {
        hints: ['When you are online, run `amboras login` and then `amboras actions sync`.'],
      });
    }
    throw e;
  }
}

function age(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'less than a minute';
  if (m < 120) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

/** Sign-in changed (login / logout): what this host showed the previous connection is no longer true. */
export async function clearHostCache(ctx: Ctx): Promise<void> {
  await rm(hostDir(ctx), { recursive: true, force: true });
}

interface CachedHelp {
  list_etag?: string;
  data: unknown;
}

/** One action's help, cached per action and valid only for the list ETag it was fetched under. */
export async function readHelp(ctx: Ctx, name: string, list: ActionList | undefined): Promise<unknown | undefined> {
  const h = await readJson<CachedHelp>(helpPath(ctx, name));
  if (!h || !list?.etag || h.list_etag !== list.etag) return undefined;
  return h.data;
}

export async function fetchHelp(ctx: Ctx, name: string, list: ActionList | undefined, timeoutMs?: number): Promise<unknown> {
  const { api, apiError } = await import('./session.js');
  const res = await api(ctx, {
    method: 'GET',
    path: `/v1/actions/${encodeURIComponent(name)}`,
    query: { store_id: ctx.flags.store },
    timeoutMs,
  });
  if (res.status !== 200) throw apiError(res);
  const data = (res.json as { data?: unknown } | undefined)?.data;
  if (list?.etag && !list.snapshot) await writeJson(helpPath(ctx, name), { list_etag: list.etag, data } satisfies CachedHelp);
  return data;
}
