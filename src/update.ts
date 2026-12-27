import { join } from 'node:path';
import type { IO } from './io.js';
import { cacheDir } from './paths.js';
import { readJson, writeJson } from './storage.js';

/**
 * "A newer version exists", the way npm's update-notifier does it:
 *
 *  - the command never talks to the registry. When a check is due it starts a detached child
 *    (`amboras __update-check`) and goes on; nothing the child does can delay or fail the command;
 *  - at most one check a day, counted from when it was STARTED, so an offline machine does not retry
 *    on every command;
 *  - the notice is two lines on stderr after a command that succeeded, at most once a day, and only
 *    when a person is there to read it: stderr is a terminal, no --json, no --quiet, not CI.
 *
 * Nothing about the user or the command is sent: the request is a plain GET of the package's public
 * `latest` document. Two files, one writer each, so the command and the child never overwrite each
 * other: `update-check.json` (the command: when it last started a check, when it last told the user)
 * and `update-latest.json` (the child: what the registry said).
 */
export const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60_000;
export const LATEST_URL = 'https://registry.npmjs.org/@amboras-dev/cli/latest';
export const INSTALL_COMMAND = 'npm install -g @amboras-dev/cli';
export const UPDATE_CHECK_COMMAND = '__update-check';

/** Release versions only (`1.2.3`). Anything else from the registry or a state file is ignored. */
const RELEASE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

interface CheckState {
  checked_at?: number;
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

/** Whether this run may start a check and print a notice. Decided once the flags are known. */
export function updatesEnabled(io: IO, opts: { json: boolean; quiet: boolean; command: string | undefined }): boolean {
  if (!io.stderrIsTTY || !io.startUpdateCheck) return false;
  if (opts.json || opts.quiet) return false;
  if (io.env.CI || OFF.test(io.env.AMBORAS_NO_UPDATE_NOTIFIER ?? '') || OFF.test(io.env.NO_UPDATE_NOTIFIER ?? '')) return false;
  // A completion script is `eval`ed by the shell: nothing unasked for goes near it.
  return opts.command !== 'completion';
}

const checkPath = (io: IO): string => join(cacheDir(io), 'update-check.json');
const latestPath = (io: IO): string => join(cacheDir(io), 'update-latest.json');

const time = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
/** Within the last day. A time in the future (a clock that was wrong) does not count. */
const recent = (io: IO, at: number | undefined): boolean => at !== undefined && at <= io.now() && io.now() - at < UPDATE_CHECK_EVERY_MS;

async function readCheck(io: IO): Promise<CheckState> {
  const s = await readJson<CheckState>(checkPath(io));
  return s && typeof s === 'object' ? { checked_at: time(s.checked_at), notified_at: time(s.notified_at) } : {};
}

/**
 * Called once per command, after it ran. Starts the daily check when one is due, and returns the
 * notice to print when there is one and `succeeded` (an error stays the last thing on the screen).
 * Never throws and never waits for the network.
 */
export async function updateNotice(io: IO, current: string, succeeded: boolean): Promise<string | undefined> {
  try {
    let state = await readCheck(io);
    if (!recent(io, state.checked_at)) {
      // Recorded BEFORE the child starts: a check that fails, or a cache that the child cannot
      // write, is still not repeated until tomorrow. If this write fails, no check is started.
      state = { ...state, checked_at: io.now() };
      await writeJson(checkPath(io), state);
      await io.startUpdateCheck?.(); // started before this returns: the process exits right after
    }
    if (!succeeded || recent(io, state.notified_at)) return undefined;
    const latest = (await readJson<{ latest?: unknown }>(latestPath(io)))?.latest;
    if (!isNewer(latest, current)) return undefined;
    await writeJson(checkPath(io), { ...state, notified_at: io.now() } satisfies CheckState);
    return `\nA new version of amboras is available: ${current} → ${latest}\nUpdate with: ${INSTALL_COMMAND}\n`;
  } catch {
    return undefined;
  }
}

/** The detached child (`amboras __update-check`): one request, one file, no output. */
export async function runUpdateCheck(io: IO): Promise<void> {
  try {
    const latest = await io.latestVersion?.();
    if (typeof latest === 'string' && RELEASE.test(latest)) await writeJson(latestPath(io), { latest });
  } catch {
    // offline, a registry error, a cache that cannot be written: tomorrow's check tries again
  }
}
