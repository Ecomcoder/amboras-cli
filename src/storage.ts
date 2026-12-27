import { mkdir, readFile, rename, writeFile, chmod, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { IO } from './io.js';
import { configDir } from './paths.js';

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return undefined; // missing or corrupt: both mean "nothing usable here"
  }
}

/** Atomic write (temp file + rename), so a crash or a second process never leaves half a file. */
export async function writeJson(path: string, value: unknown, mode = 0o644): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode });
  await chmod(tmp, mode).catch(() => {});
  await rename(tmp, path);
}

// ── config.json: non-secret settings ────────────────────────────────────────────────────────────

export interface OAuthClient {
  client_id: string;
  /** The loopback port this client was registered with; reused so one registration serves every login. */
  port: number;
  registration_endpoint: string;
}

interface ConfigFile {
  default_store?: Record<string, string>;
  clients?: Record<string, OAuthClient>;
}

const configPath = (io: IO): string => join(configDir(io), 'config.json');

export async function readConfig(io: IO): Promise<ConfigFile> {
  return (await readJson<ConfigFile>(configPath(io))) ?? {};
}

export async function updateConfig(io: IO, change: (c: ConfigFile) => void): Promise<void> {
  const c = await readConfig(io);
  change(c);
  await writeJson(configPath(io), c, 0o600);
}

// ── credentials: OS keychain when it loads, else credentials.json (0600) ───────────────────────────

export interface Credentials {
  access_token: string;
  refresh_token?: string;
  /** Epoch ms; absent when the server gave no `expires_in`. */
  expires_at?: number;
  scope?: string;
  client_id: string;
  token_endpoint: string;
  /** RFC 8707 resource indicator, when the protected-resource metadata named one. */
  resource?: string;
}

export type StorageKind = 'keychain' | 'file';

const SERVICE = 'amboras-cli';

interface KeyringEntry {
  getPassword(): string | null;
  setPassword(value: string): void;
  deletePassword(): boolean;
}

/** `@napi-rs/keyring` is an optional dependency: absent, unbuildable or disabled all mean "use the file". */
async function keyringEntry(io: IO, host: string): Promise<KeyringEntry | undefined> {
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

export async function loadCredentials(
  io: IO,
  host: string,
): Promise<{ creds: Credentials; storage: StorageKind } | undefined> {
  const entry = await keyringEntry(io, host);
  if (entry) {
    try {
      const raw = entry.getPassword();
      if (raw) return { creds: JSON.parse(raw) as Credentials, storage: 'keychain' };
    } catch {
      // fall through to the file
    }
  }
  const file = await readJson<Record<string, Credentials>>(credentialsFilePath(io));
  const creds = file?.[host];
  return creds ? { creds, storage: 'file' } : undefined;
}

export async function saveCredentials(io: IO, host: string, creds: Credentials): Promise<StorageKind> {
  const entry = await keyringEntry(io, host);
  if (entry) {
    try {
      entry.setPassword(JSON.stringify(creds));
      await removeFromFile(io, host); // never leave a second, stale copy behind
      return 'keychain';
    } catch {
      // keychain present but unusable (locked, no secret service): use the file
    }
  }
  const path = credentialsFilePath(io);
  const file = (await readJson<Record<string, Credentials>>(path)) ?? {};
  file[host] = creds;
  await writeJson(path, file, 0o600);
  return 'file';
}

export async function removeCredentials(io: IO, host: string): Promise<void> {
  const entry = await keyringEntry(io, host);
  if (entry) {
    try {
      entry.deletePassword();
    } catch {
      // nothing stored
    }
  }
  await removeFromFile(io, host);
}

async function removeFromFile(io: IO, host: string): Promise<void> {
  const path = credentialsFilePath(io);
  const file = await readJson<Record<string, Credentials>>(path);
  if (!file || !(host in file)) return;
  delete file[host];
  if (Object.keys(file).length === 0) await rm(path, { force: true });
  else await writeJson(path, file, 0o600);
}
