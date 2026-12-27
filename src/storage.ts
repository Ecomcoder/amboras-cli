import { chmod, link, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { IO, KeyringEntry } from './io.js';
import { cacheDir, configDir } from './paths.js';

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return undefined; // missing or corrupt: both mean "nothing usable here"
  }
}

/** Creates `dir` private to the user, and tightens it when it already exists with a wider mode. */
async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
}

/**
 * Tightens the config and cache directories to 0700 if they exist (an older version, another tool
 * or a loose umask may have made them wider). Called once per run, before anything is read.
 */
export async function tightenDirs(io: IO): Promise<void> {
  await Promise.all([chmod(configDir(io), 0o700).catch(() => {}), chmod(cacheDir(io), 0o700).catch(() => {})]);
}

/** Atomic write (temp file + rename), so a crash or a second process never leaves half a file. */
export async function writeJson(path: string, value: unknown, mode = 0o644): Promise<void> {
  await privateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value), { mode });
    await chmod(tmp, mode).catch(() => {});
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {}); // a write that failed leaves nothing behind
    throw e;
  }
}
let tmpSeq = 0;

// ── the lock: one writer at a time for config.json, credentials.json and the token refresh ───────

export const LOCK_STALE_MS = 30_000;
const lockPath = (io: IO): string => join(configDir(io), 'lock');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` while holding `<config>/lock`: created with O_EXCL, holding `<pid> <epoch ms>`. A lock
 * older than 30 s belongs to a process that died and is taken over. It is NOT reentrant: code that
 * already holds it calls the `...Locked` functions below, never the public ones.
 * (Real time, not `io.now()`: a lock is about other processes, and tests freeze that clock.)
 */
export async function withLock<T>(io: IO, fn: () => Promise<T>): Promise<T> {
  const path = lockPath(io);
  await privateDir(dirname(path));
  const mine = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}`;
  for (;;) {
    try {
      const fh = await open(path, 'wx', 0o600);
      await fh.writeFile(mine);
      await fh.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const seen = await readFile(path, 'utf8').catch(() => undefined);
    if (seen === undefined) continue; // released between our two calls
    // Its age: the timestamp inside, or the file's own when the holder has not written it yet.
    let at = Number(seen.split(' ')[1]);
    if (!Number.isFinite(at)) at = (await stat(path).catch(() => undefined))?.mtimeMs ?? Date.now();
    if (Date.now() - at < LOCK_STALE_MS) {
      await sleep(20 + Math.random() * 30);
      continue;
    }
    // Stale. Take it away by rename, which only one contender wins; if what we moved
    // is not what we judged stale, someone took the lock in between: put theirs back.
    const aside = `${path}.${process.pid}.stale`;
    try {
      await rename(path, aside);
      if ((await readFile(aside, 'utf8').catch(() => seen)) !== seen) await link(aside, path).catch(() => {});
      await rm(aside, { force: true });
    } catch {
      // another contender won the rename
    }
  }
  try {
    return await fn();
  } finally {
    // only remove a lock that is still ours (it may have been taken over after 30 s)
    if ((await readFile(path, 'utf8').catch(() => undefined)) === mine) await rm(path, { force: true });
  }
}

// ── config.json: non-secret settings ────────────────────────────────────────────────────────────

export interface OAuthClient {
  client_id: string;
  registration_endpoint: string;
  /** The redirect URI this client was registered with (no port: RFC 8252 §7.3). */
  redirect_uri: string;
}

interface ConfigFile {
  default_store?: Record<string, string>;
  clients?: Record<string, OAuthClient>;
  /** Which store holds the sign-in of each API host. The other one is never read for that host. */
  credential_store?: Record<string, StorageKind>;
}

const configPath = (io: IO): string => join(configDir(io), 'config.json');

/** Tolerates a hand-edited or damaged file: anything that is not an object of objects reads as empty. */
export async function readConfig(io: IO): Promise<ConfigFile> {
  const raw = await readJson<unknown>(configPath(io));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const c = raw as Record<string, unknown>;
  const section = <T>(v: unknown): Record<string, T> | undefined =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, T>) : undefined;
  return { default_store: section(c.default_store), clients: section(c.clients), credential_store: section(c.credential_store) };
}

async function updateConfigLocked(io: IO, change: (c: ConfigFile) => void): Promise<void> {
  const c = await readConfig(io);
  const before = JSON.stringify(c);
  change(c);
  if (JSON.stringify(c) !== before) await writeJson(configPath(io), c, 0o600);
}

/** Read-modify-write under the lock, so two processes cannot lose each other's change. */
export async function updateConfig(io: IO, change: (c: ConfigFile) => void): Promise<void> {
  await withLock(io, () => updateConfigLocked(io, change));
}

// ── credentials: OS keychain when it loads, else credentials.json (0600) ───────────────────────────

export interface Credentials {
  access_token: string;
  refresh_token?: string;
  /** Epoch ms; absent when the server gave no `expires_in`. */
  expires_at?: number;
  scope?: string;
  client_id: string;
  /** The authorization server this sign-in came from; the token endpoint must be on its origin. */
  issuer: string;
  token_endpoint: string;
  /** RFC 8707 resource indicator, when the protected-resource metadata named one. */
  resource?: string;
  /** The API base this sign-in was made for. It is never used for another one. */
  api?: string;
}

/**
 * What a token must look like to go into a header: visible ASCII, no whitespace. Checked wherever
 * a token is read (environment, keychain, file, a token response), so a value that the HTTP layer
 * would refuse, quoting it in its error, never gets that far.
 */
export const isTokenShape = (token: unknown): token is string => typeof token === 'string' && /^[\x21-\x7e]+$/.test(token);

export type StorageKind = 'keychain' | 'file';

const SERVICE = 'amboras-cli';

/** `@napi-rs/keyring` is an optional dependency: absent, unbuildable or disabled all mean "use the file". */
async function keyringEntry(io: IO, host: string): Promise<KeyringEntry | undefined> {
  if (io.keyring) return io.keyring(host);
  if (io.env.AMBORAS_NO_KEYRING) return undefined;
  try {
    const spec = '@napi-rs/keyring';
    const mod = (await import(spec)) as { Entry: new (service: string, account: string) => KeyringEntry };
    return new mod.Entry(SERVICE, host);
  } catch {
    return undefined;
  }
}

export const credentialsFilePath = (io: IO): string => join(configDir(io), 'credentials.json');

const usable = (c: unknown): c is Credentials =>
  typeof c === 'object' && c !== null && typeof (c as Credentials).access_token === 'string' && (c as Credentials).access_token !== '';

async function readFileCredentials(io: IO): Promise<Record<string, Credentials>> {
  const raw = await readJson<unknown>(credentialsFilePath(io));
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, Credentials>) : {};
}

/**
 * The stored sign-in. `config.credential_store` says which store is authoritative for this host and
 * only that one is read, so a copy left behind in the other (a keychain entry that could not be
 * deleted when the keychain stopped working) can never be returned.
 */
export async function loadCredentials(
  io: IO,
  host: string,
): Promise<{ creds: Credentials; storage: StorageKind } | undefined> {
  const authority = (await readConfig(io)).credential_store?.[host];
  if (authority !== 'file') {
    const entry = await keyringEntry(io, host);
    if (entry) {
      try {
        const raw = entry.getPassword();
        const creds: unknown = raw ? JSON.parse(raw) : undefined;
        if (usable(creds)) return { creds, storage: 'keychain' };
      } catch {
        // unreadable: fall through
      }
    }
    if (authority === 'keychain') return undefined;
  }
  const file = await readFileCredentials(io);
  const creds = Object.hasOwn(file, host) ? file[host] : undefined;
  return usable(creds) ? { creds, storage: 'file' } : undefined;
}

/** For code that already holds the lock (the token refresh). */
export async function saveCredentialsLocked(io: IO, host: string, creds: Credentials): Promise<StorageKind> {
  const record = (kind: StorageKind): Promise<void> =>
    updateConfigLocked(io, (c) => {
      (c.credential_store ??= {})[host] = kind;
    });
  const entry = await keyringEntry(io, host);
  if (entry) {
    try {
      entry.setPassword(JSON.stringify(creds));
      await record('keychain');
      await removeFromFile(io, host); // never leave a second, stale copy behind
      return 'keychain';
    } catch {
      // keychain present but unusable (locked, no secret service): use the file
    }
  }
  const file = await readFileCredentials(io);
  file[host] = creds;
  await writeJson(credentialsFilePath(io), file, 0o600);
  await record('file'); // from here on the keychain is not read for this host, whatever it still holds
  if (entry) {
    try {
      entry.deletePassword(); // best effort: it holds a refresh token that is now stale
    } catch {
      // the marker above already keeps it from being used
    }
  }
  return 'file';
}

export async function saveCredentials(io: IO, host: string, creds: Credentials): Promise<StorageKind> {
  return withLock(io, () => saveCredentialsLocked(io, host, creds));
}

/**
 * `logout`: clears BOTH stores, whichever was in use, then the marker, the client registration and
 * the default store of this API origin. Returns where a credential is STILL stored when it could
 * not be removed (empty: all gone). In that case nothing else is touched: the marker stays, so the
 * copy that is authoritative today stays the one that is read.
 */
export async function removeCredentials(io: IO, host: string): Promise<string[]> {
  return withLock(io, async () => {
    const left: string[] = [];
    const entry = await keyringEntry(io, host);
    if (entry) {
      try {
        entry.deletePassword();
      } catch {
        // Either nothing was stored (some keychains throw for that), or the delete failed: look.
        let gone = false;
        try {
          gone = entry.getPassword() === null;
        } catch {
          // cannot even be read: not known to be gone
        }
        if (!gone) left.push(`the OS keychain (service "${SERVICE}", account "${host}")`);
      }
    }
    try {
      await removeFromFile(io, host);
    } catch {
      left.push(`the file ${credentialsFilePath(io)}`);
    }
    if (left.length) return left;
    await updateConfigLocked(io, (c) => {
      for (const section of [c.credential_store, c.clients, c.default_store]) if (section) delete section[host];
    });
    return left;
  });
}

async function removeFromFile(io: IO, host: string): Promise<void> {
  const path = credentialsFilePath(io);
  const file = await readFileCredentials(io);
  if (!Object.hasOwn(file, host)) return;
  delete file[host];
  if (Object.keys(file).length === 0) await rm(path, { force: true });
  else await writeJson(path, file, 0o600);
}
