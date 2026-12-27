import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT } from './errors.js';
import { warnOnce, note, type Ctx } from './context.js';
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
/**
 * A cached list that could not be refreshed is still believed about an action's mode for this long.
 * The server enforces everything; asking before a read is a courtesy, not a control.
 */
export const DISTRUST_AFTER_MS = 7 * 24 * 60 * 60_000;

/** `area.resource.verb`: exactly three segments of `[a-z0-9_]`. Nothing else is ever a command. */
const ACTION_NAME = /^[a-z0-9_]+(\.[a-z0-9_]+){2}$/;
const TOOL_NAME = /^[a-z0-9_]+$/;

export const isActionName = (name: unknown): name is string => typeof name === 'string' && ACTION_NAME.test(name);

interface Checked {
  actions: Action[];
  /** Entries whose name or tool is a string that breaks the naming rule. */
  invalidNames: number;
  /** Entries that are not an action at all: not an object, a field missing or of the wrong type. */
  malformed: number;
}

/**
 * THE validator of an action list, for the API response, the disk cache and the snapshot alike.
 * What it returns is rebuilt field by field, so nothing unchecked rides along. An entry it rejects
 * does not exist for routing, help or completion.
 */
export function checkActions(raw: unknown): Checked | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Checked = { actions: [], invalidNames: 0, malformed: 0 };
  const seen = new Set<string>();
  for (const e of raw as unknown[]) {
    const a = e as Partial<Action> | null;
    if (
      typeof a !== 'object' || a === null ||
      typeof a.name !== 'string' || typeof a.tool !== 'string' || typeof a.mode !== 'string' ||
      typeof a.summary !== 'string' || typeof a.available !== 'boolean' ||
      (a.reason !== undefined && a.reason !== null && typeof a.reason !== 'string')
    ) {
      out.malformed++;
    } else if (!ACTION_NAME.test(a.name) || !TOOL_NAME.test(a.tool)) {
      out.invalidNames++;
    } else if (!seen.has(a.name)) {
      seen.add(a.name);
      out.actions.push({ name: a.name, tool: a.tool, mode: a.mode, summary: a.summary, available: a.available, ...(a.reason ? { reason: a.reason } : {}) });
    }
  }
  return out;
}

const plural = (n: number): string => `${n} ${n === 1 ? 'entry' : 'entries'}`;

/**
 * A list file from disk (the cache, or the snapshot). Wrong types anywhere mean "no cache": one
 * warning, and the caller refetches. Well-typed entries with a bad name are dropped and counted.
 */
function checkStoredList(ctx: Ctx | undefined, raw: unknown): ActionList | undefined {
  if (raw === undefined) return undefined;
  const l = raw as Partial<ActionList> | null;
  const checked = typeof l === 'object' && l !== null ? checkActions(l.actions) : undefined;
  if (!checked || checked.malformed || (l!.etag !== undefined && typeof l!.etag !== 'string')) {
    if (ctx) warnOnce(ctx, 'cache-shape', 'warning: the cached action list is damaged; ignoring it');
    return undefined;
  }
  if (checked.invalidNames && ctx) warnOnce(ctx, 'cache-names', `warning: ignored ${plural(checked.invalidNames)} with an invalid action name in the cached action list`);
  const time = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    etag: l!.etag,
    fetched_at: time(l!.fetched_at),
    checked_at: time(l!.checked_at),
    store_id: typeof l!.store_id === 'string' ? l!.store_id : null,
    count: checked.actions.length,
    actions: checked.actions,
  };
}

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
export async function loadSnapshot(ctx?: Ctx): Promise<ActionList | undefined> {
  try {
    const path = fileURLToPath(new URL('../snapshot.json', import.meta.url));
    const s = checkStoredList(ctx, JSON.parse(await readFile(path, 'utf8')));
    return s && { ...s, fetched_at: 0, checked_at: 0, snapshot: true };
  } catch {
    return undefined;
  }
}

/** The cached list for exactly this host + store, or undefined. Disk only. */
export async function readList(ctx: Ctx): Promise<ActionList | undefined> {
  return checkStoredList(ctx, await readJson<unknown>(listPath(ctx)));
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
    const l = checkStoredList(ctx, await readJson<unknown>(join(hostDir(ctx), d, 'actions.json')));
    if (l) return l;
  }
  return loadSnapshot(ctx);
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
  const body = res.json as { store_id?: unknown; actions?: unknown } | null | undefined;
  const checked = res.status === 200 && typeof body === 'object' && body !== null ? checkActions(body.actions) : undefined;
  if (!checked) throw apiError(res);
  // The boundary: a name that is not area.resource.verb never reaches the cache, so it can never
  // become a command, a help line or a completion candidate.
  const refused = checked.invalidNames + checked.malformed;
  if (refused) warnOnce(ctx, 'api-names', `warning: ignored ${plural(refused)} with an invalid action name or shape in the API's action list`);
  const list: ActionList = {
    etag: res.headers.get('etag') ?? undefined,
    fetched_at: now,
    checked_at: now,
    store_id: typeof body!.store_id === 'string' ? body!.store_id : null,
    count: checked.actions.length,
    actions: checked.actions,
  };
  await writeJson(listPath(ctx), list);
  return { list, changed: true };
}

/**
 * The list for running things: the disk cache when it was checked within the hour, otherwise one
 * conditional request. Offline or an API error while revalidating: the stale cache plus one stderr
 * line. Nothing cached and nothing reachable: a clear error.
 *
 * A list that could not be refreshed for 7 days (`DISTRUST_AFTER_MS`), or the bundled one, is still
 * used to find the command, but `ctx.listUnverified` is set: running anything from it then asks first.
 */
export async function ensureList(ctx: Ctx, opts: { force?: boolean; silent?: boolean } = {}): Promise<ActionList> {
  const cached = await readList(ctx);
  if (cached && !opts.force && ctx.io.now() - cached.checked_at < REVALIDATE_AFTER_MS) return cached;
  try {
    return (await syncList(ctx, cached)).list;
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    if (cached) {
      // (Not for a refused sign-in: the action call carries the same token and is refused the same way,
      // and "sign in again" is the error to show, not "confirm".)
      if (e.exitCode !== EXIT.AUTH && ctx.io.now() - cached.checked_at >= DISTRUST_AFTER_MS) ctx.listUnverified = true;
      if (!opts.silent) note(ctx, `warning: could not refresh the action list (${e.message}); using the copy cached ${age(ctx.io.now() - cached.fetched_at)} ago`);
      return cached;
    }
    if (e.exitCode === EXIT.NETWORK) {
      const snap = await loadSnapshot(ctx);
      if (snap) {
        ctx.listUnverified = true;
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
