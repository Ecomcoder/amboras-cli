import { join } from 'node:path';
import type { IO } from './io.js';
import { cacheDir } from './paths.js';
import { readJson, writeJson } from './storage.js';

/**
 * "A newer version exists", the way `gh` and npm's update-notifier do it: at most one registry
 * request a day, never when output is not a terminal or in CI, never delaying the command, and the
 * notice goes to stderr after the command's own output. Nothing about the user or the command is
 * sent: the request is a plain GET of the package's public `latest` document.
 */
export const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60_000;
export const LATEST_URL = 'https://registry.npmjs.org/@amboras-dev/cli/latest';
export const INSTALL_COMMAND = 'npm install -g @amboras-dev/cli';

/** Release versions only (`1.2.3`). Anything else from the registry or the state file is ignored. */
const RELEASE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

interface UpdateState {
  checked_at: number;
  latest?: string;
  notified_at?: number;
}

export function isNewer(candidate: unknown, current: string): candidate is string {
  const a = typeof candidate === 'string' ? RELEASE.exec(candidate) : null;
  const b = RELEASE.exec(current);
  if (!a || !b) return false; // a prerelease or a dev build never nags, and never is nagged about
  for (let i = 1; i <= 3; i++) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  }
  return false;
}

const OFF = /^(1|true|yes)$/i;

/** Whether this run may check and notify at all. */
export function updatesEnabled(io: IO, argv: string[]): boolean {
  if (!io.stderrIsTTY || !io.latestVersion) return false;
  if (io.env.CI || OFF.test(io.env.AMBORAS_NO_UPDATE_NOTIFIER ?? '') || OFF.test(io.env.NO_UPDATE_NOTIFIER ?? '')) return false;
  // Completion output is read by a shell, and its script is `eval`ed: neither may carry a notice.
  return argv[0] !== '__complete' && argv[0] !== 'completion';
}

const statePath = (io: IO): string => join(cacheDir(io), 'update-check.json');

async function readState(io: IO): Promise<UpdateState | undefined> {
  const s = await readJson<UpdateState>(statePath(io));
  return s && typeof s === 'object' && typeof s.checked_at === 'number' ? s : undefined;
}

export interface UpdateCheck {
  /** Stops a check still in flight and returns the line to print, if one is due. Never throws. */
  finish(): Promise<string | undefined>;
}

/** Starts the daily check in the background (when one is due) and returns the handle to end it. */
export function startUpdateCheck(io: IO, current: string, argv: string[]): UpdateCheck | undefined {
  if (!updatesEnabled(io, argv)) return undefined;
  const abort = new AbortController();
  const refreshed = (async (): Promise<void> => {
    const state = await readState(io);
    if (state && io.now() - state.checked_at < UPDATE_CHECK_EVERY_MS && state.checked_at <= io.now()) return;
    const latest = await io.latestVersion!(abort.signal);
    await writeJson(statePath(io), {
      checked_at: io.now(),
      ...(typeof latest === 'string' && RELEASE.test(latest) ? { latest } : {}),
      ...(state?.notified_at !== undefined ? { notified_at: state.notified_at } : {}),
    } satisfies UpdateState);
  })().catch(() => undefined); // offline, a registry error, a read-only cache: no notice, no noise

  return {
    async finish() {
      try {
        // The command is done. A check still running is dropped, so it never costs the user time.
        const done = await Promise.race([refreshed.then(() => true), new Promise<false>((r) => setImmediate(() => r(false)))]);
        if (!done) abort.abort();
        const state = await readState(io);
        if (!state || !isNewer(state.latest, current)) return undefined;
        if (state.notified_at !== undefined && io.now() - state.notified_at < UPDATE_CHECK_EVERY_MS && state.notified_at <= io.now()) return undefined;
        await writeJson(statePath(io), { ...state, notified_at: io.now() } satisfies UpdateState);
        return `\nA new version of amboras is available: ${current} → ${state.latest}\nUpdate with: ${INSTALL_COMMAND}\n`;
      } catch {
        return undefined;
      }
    },
  };
}
