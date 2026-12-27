import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IO } from '../src/io.js';
import { run } from '../src/main.js';
import type { FakeApi } from './fake-server.js';

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/** One isolated "machine": its own config + cache dirs, clock, terminal and browser. */
export class Sandbox {
  dir = mkdtempSync(join(tmpdir(), 'amboras-test-'));
  env: Record<string, string | undefined>;
  clock = Date.UTC(2026, 0, 15, 12, 0, 0);
  stdinIsTTY = false;
  stdoutIsTTY = false;
  stdin = '';
  /** Terminal width, when the test cares. */
  columns: number | undefined;
  /** Answers to confirmation prompts, in order. */
  answers: string[] = [];
  prompts: string[] = [];
  opened: string[] = [];
  /** What the "browser" does with the sign-in URL. Default: follow the redirect like a consenting user. */
  browser: (url: string) => Promise<void> = async (url) => {
    const res = await fetch(url, { redirect: 'manual' });
    const location = res.headers.get('location');
    if (!location) throw new Error(`authorize did not redirect: ${res.status} ${await res.text()}`);
    await fetch(location);
  };
  /** A stand-in OS keychain (see test/security.test.ts). Absent: the credentials file is used. */
  keyring: IO['keyring'];
  /** Everything ever written, for "the token never appears" checks. */
  transcript = '';

  constructor(api?: FakeApi) {
    this.env = {
      XDG_CONFIG_HOME: join(this.dir, 'config'),
      XDG_CACHE_HOME: join(this.dir, 'cache'),
      AMBORAS_API_URL: api?.url,
      AMBORAS_NO_KEYRING: '1', // tests must never touch the developer's real keychain
    };
  }

  get configDir(): string {
    return join(this.dir, 'config', 'amboras');
  }
  get cacheDir(): string {
    return join(this.dir, 'cache', 'amboras');
  }

  async cli(...args: string[]): Promise<Result> {
    let stdout = '';
    let stderr = '';
    const io: IO = {
      env: this.env,
      out: (t) => {
        stdout += t;
        this.transcript += t;
      },
      err: (t) => {
        stderr += t;
        this.transcript += t;
      },
      stdoutIsTTY: this.stdoutIsTTY,
      stdinIsTTY: this.stdinIsTTY,
      readStdin: async () => this.stdin,
      prompt: async (q) => {
        this.prompts.push(q);
        stderr += q;
        return this.answers.shift() ?? '';
      },
      openBrowser: async (url) => {
        this.opened.push(url);
        await this.browser(url);
      },
      now: () => this.clock,
      columns: this.columns,
      platform: 'linux',
      homedir: this.dir,
      keyring: this.keyring,
    };
    const code = await run(args, io);
    return { code, stdout, stderr };
  }

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
