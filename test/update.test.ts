import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startUpdateCheck, type IO } from '../src/io.js';
import { run } from '../src/main.js';
import { isNewer, runUpdateCheck, updateNotice, updatesEnabled, UPDATE_CHECK_EVERY_MS } from '../src/update.js';

const CURRENT = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const NEXT = CURRENT.replace(/^(\d+)\./, (_, m: string) => `${Number(m) + 1}.`);

let dir: string;
let clock: number;
let started: number;
let stderr: string;
let stdout: string;

/** A terminal session that touches nothing real: no keychain, no network, an API on a closed local port. */
const io = (over: Partial<IO> = {}): IO =>
  ({
    env: { XDG_CACHE_HOME: join(dir, 'cache'), XDG_CONFIG_HOME: join(dir, 'config'), AMBORAS_API_URL: 'http://127.0.0.1:9' },
    out: (t: string) => void (stdout += t),
    err: (t: string) => void (stderr += t),
    stdoutIsTTY: true,
    stdinIsTTY: true,
    stderrIsTTY: true,
    startUpdateCheck: () => void started++,
    keyring: () => undefined,
    now: () => clock,
    platform: 'linux',
    homedir: dir,
    ...over,
  }) as IO;

const cache = (): string => join(dir, 'cache', 'amboras');
const check = (): { checked_at?: number; notified_at?: number } => JSON.parse(readFileSync(join(cache(), 'update-check.json'), 'utf8'));
const seed = (file: 'update-check.json' | 'update-latest.json', content: unknown): void => {
  mkdirSync(cache(), { recursive: true });
  writeFileSync(join(cache(), file), typeof content === 'string' ? content : JSON.stringify(content));
};
/** What the detached child leaves behind when the registry answered `version`. */
const registrySaid = (version: unknown): void => seed('update-latest.json', { latest: version });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'amboras-update-'));
  clock = 1_800_000_000_000;
  started = 0;
  stderr = '';
  stdout = '';
});
afterEach(() => {
  try {
    chmodSync(cache(), 0o700);
  } catch {
    // never created
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('isNewer', () => {
  it('compares release versions numerically and ignores everything else', () => {
    expect(isNewer('0.10.0', '0.9.9')).toBe(true);
    expect(isNewer('1.0.0', '0.99.99')).toBe(true);
    expect(isNewer('0.1.1', '0.1.1')).toBe(false);
    expect(isNewer('0.1.0', '0.1.1')).toBe(false);
    for (const bad of ['1.0.0-beta.1', 'latest', '', '9.9.9\x1b[31m', '9.9', undefined, 9, null, '9.9.9\nrm -rf', ['9.9.9']]) expect(isNewer(bad, '0.1.0'), String(bad)).toBe(false);
    expect(isNewer('9.9.9', '0.1.0-dev')).toBe(false); // a dev build is never nagged
  });
});

describe('whether a run may check and notify', () => {
  const on = { json: false, quiet: false, command: 'stores' };
  it('only for a person at a terminal: not with --json or --quiet, in CI, by opt-out, or for completion', () => {
    expect(updatesEnabled(io(), on)).toBe(true);
    expect(updatesEnabled(io({ stderrIsTTY: false }), on)).toBe(false);
    expect(updatesEnabled(io({ startUpdateCheck: undefined }), on)).toBe(false);
    expect(updatesEnabled(io(), { ...on, json: true })).toBe(false);
    expect(updatesEnabled(io(), { ...on, quiet: true })).toBe(false);
    expect(updatesEnabled(io(), { ...on, command: 'completion' })).toBe(false);
    for (const env of [{ CI: 'true' }, { AMBORAS_NO_UPDATE_NOTIFIER: '1' }, { NO_UPDATE_NOTIFIER: 'true' }]) expect(updatesEnabled(io({ env }), on), JSON.stringify(env)).toBe(false);
  });
});

describe('the daily check', () => {
  it('is started at most once a day, counted from when it started, whatever came of it', async () => {
    expect(await updateNotice(io(), CURRENT, true)).toBeUndefined(); // nothing known yet
    expect(started).toBe(1);
    expect(check().checked_at).toBe(clock);

    // The child never answered (offline). The next commands do not start another one today.
    for (let i = 0; i < 5; i++) {
      clock += 60_000;
      await updateNotice(io(), CURRENT, true);
    }
    expect(started).toBe(1);

    clock += UPDATE_CHECK_EVERY_MS;
    await updateNotice(io(), CURRENT, true);
    expect(started).toBe(2);
  });

  it('a failed command starts the check too, but prints nothing and does not use up the notice', async () => {
    registrySaid(NEXT);
    expect(await updateNotice(io(), CURRENT, false)).toBeUndefined();
    expect(started).toBe(1);
    expect(check().notified_at).toBeUndefined();
    expect(await updateNotice(io(), CURRENT, true)).toContain(`${CURRENT} → ${NEXT}`);
  });

  it('tells the user once a day', async () => {
    registrySaid(NEXT);
    const first = await updateNotice(io(), CURRENT, true);
    expect(first).toContain(`A new version of amboras is available: ${CURRENT} → ${NEXT}`);
    expect(first).toContain('npm install -g @amboras-dev/cli');
    expect(check()).toEqual({ checked_at: clock, notified_at: clock });

    clock += 60_000;
    expect(await updateNotice(io(), CURRENT, true)).toBeUndefined();
    clock += UPDATE_CHECK_EVERY_MS;
    expect(await updateNotice(io(), CURRENT, true)).toContain(NEXT);
  });

  it('says nothing when this is the newest version, or the files hold nonsense', async () => {
    for (const latest of [CURRENT, '0.0.1', 'not-a-version', undefined, `${NEXT}\x1b]0;x\x07`, `${NEXT}\nrm -rf ~`, [NEXT], { v: NEXT }]) {
      rmSync(join(dir, 'cache'), { recursive: true, force: true });
      registrySaid(latest);
      expect(await updateNotice(io(), CURRENT, true), JSON.stringify(latest)).toBeUndefined();
    }
    for (const junk of ['junk', '[]', 'null', '{"latest":']) {
      rmSync(join(dir, 'cache'), { recursive: true, force: true });
      seed('update-latest.json', junk);
      seed('update-check.json', junk);
      expect(await updateNotice(io(), CURRENT, true), junk).toBeUndefined();
    }
  });

  it('a clock that was wrong does not silence it for good', async () => {
    registrySaid(NEXT);
    seed('update-check.json', { checked_at: clock + 10 * UPDATE_CHECK_EVERY_MS, notified_at: clock + 10 * UPDATE_CHECK_EVERY_MS });
    expect(await updateNotice(io(), CURRENT, true)).toContain(NEXT);
    expect(started).toBe(1);
  });

  it('starts no check when it cannot record that it did (a cache that cannot be written)', async () => {
    mkdirSync(cache(), { recursive: true });
    const blocked = io();
    // The state file's place is taken by a directory: the write fails, whatever the permissions.
    mkdirSync(join(cache(), 'update-check.json'));
    expect(await updateNotice(blocked, CURRENT, true)).toBeUndefined();
    expect(started).toBe(0);
  });
});

describe('the detached child', () => {
  it('writes what the registry said, and only a release version', async () => {
    await runUpdateCheck(io({ latestVersion: async () => NEXT }));
    expect(JSON.parse(readFileSync(join(cache(), 'update-latest.json'), 'utf8'))).toEqual({ latest: NEXT });
    for (const bad of ['1.0.0-rc.1', `${NEXT}\x1b[2J`, undefined]) {
      rmSync(join(dir, 'cache'), { recursive: true, force: true });
      await runUpdateCheck(io({ latestVersion: async () => bad }));
      expect(existsSync(join(cache(), 'update-latest.json')), String(bad)).toBe(false);
    }
  });

  it('never throws and prints nothing, offline or not', async () => {
    await runUpdateCheck(
      io({
        latestVersion: async () => {
          throw new Error('offline');
        },
      }),
    );
    expect(await run(['__update-check'], io({ latestVersion: async () => NEXT }))).toBe(0);
    expect(stdout + stderr).toBe('');
    expect(started).toBe(0); // the child never starts a check of its own
  });
});

describe('starting the child', () => {
  it('runs this program\'s own entry file, detached, with no streams, and does not wait for it', async () => {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
    let unref = 0;
    const fake = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      return { on: () => undefined, unref: () => void unref++ };
    }) as unknown as Parameters<typeof startUpdateCheck>[0];
    await startUpdateCheck(fake);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe(process.execPath);
    expect(calls[0]!.args[1]).toBe('__update-check');
    expect(calls[0]!.args[0]).toMatch(/[\\/]cli\.[jt]s$/); // next to io: the real entry point once built
    expect(calls[0]!.opts).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true });
    expect(existsSync(calls[0]!.opts.cwd as string)).toBe(true); // a directory that exists, and not the caller's
    expect(unref).toBe(1);
  });

  it('never throws when the process cannot be started', async () => {
    await expect(
      startUpdateCheck((() => {
        throw new Error('EAGAIN');
      }) as unknown as Parameters<typeof startUpdateCheck>[0]),
    ).resolves.toBeUndefined();
  });

  it('a write that fails leaves no temp file behind', async () => {
    mkdirSync(join(cache(), 'update-check.json'), { recursive: true });
    for (let i = 0; i < 3; i++) await updateNotice(io(), CURRENT, true);
    expect(readdirSync(cache()).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('in the program', () => {
  beforeEach(() => registrySaid(NEXT));

  it('prints the notice on stderr after the output, and stdout stays clean', async () => {
    expect(await run(['--version'], io())).toBe(0);
    expect(stdout.trim()).toBe(CURRENT);
    expect(stderr).toContain(`A new version of amboras is available: ${CURRENT} → ${NEXT}`);
  });

  it('with --json or --quiet, off a terminal, or for completion: no check, no notice, and the notice is not used up', async () => {
    for (const [args, over] of [
      [['--version', '--json'], {}],
      [['--version', '--quiet'], {}],
      [['--version'], { stderrIsTTY: false }],
      [['completion', 'zsh'], {}],
      [['--no-color', 'completion', 'zsh'], {}],
      [['__complete', 'st'], {}],
    ] as [string[], Partial<IO>][]) {
      stderr = '';
      await run(args, io(over));
      expect(stderr, args.join(' ')).not.toContain('new version');
      expect(started, args.join(' ')).toBe(0);
      expect(existsSync(join(cache(), 'update-check.json')), args.join(' ')).toBe(false);
    }
    await run(['--version'], io()); // the next plain command still gets it
    expect(stderr).toContain('new version');
  });

  it('after a command that failed, the error is the last thing printed', async () => {
    expect(await run(['logn'], io())).toBe(2);
    expect(stderr).toContain('code: usage');
    expect(stderr).not.toContain('new version');
    expect(await run(['--quiet', '--timeout', 'x', 'whoami'], io())).toBe(2); // a flag error: --quiet was asked for, and is honoured
    expect(stderr).not.toContain('new version');
  });

  it('with --json, an error document is still the last line of stderr', async () => {
    await run(['no-such-command', '--json'], io());
    expect(() => JSON.parse(stderr.trim().split('\n').pop()!)).not.toThrow();
  });
});
