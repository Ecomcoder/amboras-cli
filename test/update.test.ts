import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IO } from '../src/io.js';
import { run } from '../src/main.js';
import { isNewer, startUpdateCheck, updatesEnabled, UPDATE_CHECK_EVERY_MS } from '../src/update.js';

const CURRENT = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const NEXT = CURRENT.replace(/^(\d+)\./, (_, m: string) => `${Number(m) + 1}.`);

let dir: string;
let clock: number;
let asked: number;
let answer: () => Promise<string | undefined>;
let stderr: string;
let stdout: string;

const io = (over: Partial<IO> = {}): IO =>
  ({
    env: { XDG_CACHE_HOME: join(dir, 'cache'), XDG_CONFIG_HOME: join(dir, 'config') },
    out: (t: string) => void (stdout += t),
    err: (t: string) => void (stderr += t),
    stdoutIsTTY: true,
    stdinIsTTY: true,
    stderrIsTTY: true,
    latestVersion: async () => {
      asked++;
      return answer();
    },
    now: () => clock,
    platform: 'linux',
    homedir: dir,
    ...over,
  }) as IO;

const statePath = (): string => join(dir, 'cache', 'amboras', 'update-check.json');
const state = (): { checked_at: number; latest?: string; notified_at?: number } => JSON.parse(readFileSync(statePath(), 'utf8'));
const seed = (s: unknown): void => {
  mkdirSync(join(dir, 'cache', 'amboras'), { recursive: true });
  writeFileSync(statePath(), JSON.stringify(s));
};
/** Lets the background check finish, as a command that does real work would. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'amboras-update-'));
  clock = 1_800_000_000_000;
  asked = 0;
  answer = async () => NEXT;
  stderr = '';
  stdout = '';
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('isNewer', () => {
  it('compares release versions numerically and ignores everything else', () => {
    expect(isNewer('0.10.0', '0.9.9')).toBe(true);
    expect(isNewer('1.0.0', '0.99.99')).toBe(true);
    expect(isNewer('0.1.1', '0.1.1')).toBe(false);
    expect(isNewer('0.1.0', '0.1.1')).toBe(false);
    for (const bad of ['1.0.0-beta.1', 'latest', '', '9.9.9\x1b[31m', '9.9', undefined, 9, null, '9.9.9\nrm -rf']) expect(isNewer(bad, '0.1.0'), String(bad)).toBe(false);
    expect(isNewer('9.9.9', '0.1.0-dev')).toBe(false); // a dev build is never nagged
  });
});

describe('when the check runs', () => {
  it('is off unless stderr is a terminal, and off in CI, by opt-out, and for completion', () => {
    expect(updatesEnabled(io(), ['stores'])).toBe(true);
    expect(updatesEnabled(io({ stderrIsTTY: false }), ['stores'])).toBe(false);
    expect(updatesEnabled(io({ latestVersion: undefined }), ['stores'])).toBe(false);
    for (const env of [{ CI: 'true' }, { AMBORAS_NO_UPDATE_NOTIFIER: '1' }, { NO_UPDATE_NOTIFIER: 'true' }]) expect(updatesEnabled(io({ env }), ['stores']), JSON.stringify(env)).toBe(false);
    expect(updatesEnabled(io(), ['__complete', 'st'])).toBe(false);
    expect(updatesEnabled(io(), ['completion', 'zsh'])).toBe(false);
  });

  it('asks the registry once a day, and tells the user once a day', async () => {
    const first = startUpdateCheck(io(), CURRENT, ['stores'])!;
    await settle();
    expect(await first.finish()).toContain(`${CURRENT} → ${NEXT}`);
    expect(asked).toBe(1);
    expect(state()).toMatchObject({ checked_at: clock, latest: NEXT, notified_at: clock });

    clock += 60_000; // a minute later: no request, no second notice
    const second = startUpdateCheck(io(), CURRENT, ['stores'])!;
    await settle();
    expect(await second.finish()).toBeUndefined();
    expect(asked).toBe(1);

    clock += UPDATE_CHECK_EVERY_MS; // the next day: both again
    const third = startUpdateCheck(io(), CURRENT, ['stores'])!;
    await settle();
    expect(await third.finish()).toContain('npm install -g @amboras-dev/cli');
    expect(asked).toBe(2);
  });

  it('says nothing when this is the newest version, or the registry answers nonsense', async () => {
    for (const v of [CURRENT, '0.0.1', 'not-a-version', undefined, `${NEXT}\x1b]0;x\x07`]) {
      rmSync(join(dir, 'cache'), { recursive: true, force: true });
      answer = async () => v;
      const check = startUpdateCheck(io(), CURRENT, ['stores'])!;
      await settle();
      expect(await check.finish(), String(v)).toBeUndefined();
    }
  });

  it('never delays or fails the command: a slow or broken registry is dropped', async () => {
    let aborted = false;
    const slow = io({
      latestVersion: (signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => ((aborted = true), reject(new Error('aborted'))))),
    });
    const check = startUpdateCheck(slow, CURRENT, ['stores'])!;
    await settle(); // the request is in flight when the command finishes
    const started = Date.now();
    expect(await check.finish()).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(200);
    expect(aborted).toBe(true);

    answer = async () => {
      throw new Error('offline');
    };
    const broken = startUpdateCheck(io(), CURRENT, ['stores'])!;
    await settle();
    expect(await broken.finish()).toBeUndefined();
  });

  it('ignores a state file that was tampered with', async () => {
    for (const s of [{ checked_at: clock, latest: '9.9.9\x1b[2J' }, { checked_at: 'x', latest: '9.9.9' }, { checked_at: clock, latest: ['9.9.9'] }, 'junk']) {
      seed(s);
      answer = async () => undefined;
      const check = startUpdateCheck(io(), CURRENT, ['stores'])!;
      await settle();
      expect((await check.finish()) ?? '', JSON.stringify(s)).not.toMatch(/\x1b|9\.9\.9/);
    }
  });
});

describe('in the program', () => {
  beforeEach(() => seed({ checked_at: clock, latest: NEXT }));

  it('prints the notice on stderr after the output, and stdout stays clean', async () => {
    expect(await run(['--version'], io())).toBe(0);
    expect(stdout.trim()).toBe(CURRENT);
    expect(stderr).toContain(`A new version of amboras is available: ${CURRENT} → ${NEXT}`);
  });

  it('prints nothing with --json or --quiet, when stderr is not a terminal, or for completion', async () => {
    for (const [args, over] of [
      [['--version', '--json'], {}],
      [['--version', '--quiet'], {}],
      [['--version'], { stderrIsTTY: false }],
      [['completion', 'zsh'], {}],
      [['__complete', 'st'], {}],
    ] as [string[], Partial<IO>][]) {
      stderr = '';
      seed({ checked_at: clock, latest: NEXT });
      await run(args, io(over));
      expect(stderr, args.join(' ')).not.toContain('new version');
    }
  });

  it('with --json, an error document is still the last line of stderr', async () => {
    await run(['no-such-command', '--json'], io());
    expect(() => JSON.parse(stderr.trim().split('\n').pop()!)).not.toThrow();
  });
});
