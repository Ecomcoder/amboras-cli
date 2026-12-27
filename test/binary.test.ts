import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeApi } from './fake-server.js';

// The real executable, real process.stdout / stdin / exit codes. Needs `npm run build` first.
const bin = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const built = existsSync(bin);

let api: FakeApi;
let dir: string;
let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  api = await new FakeApi().start();
  dir = mkdtempSync(join(tmpdir(), 'amboras-bin-'));
  env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), XDG_CACHE_HOME: join(dir, 'cache'), AMBORAS_API_URL: api.url, AMBORAS_NO_KEYRING: '1' };
});
afterAll(async () => {
  await api.stop();
  rmSync(dir, { recursive: true, force: true });
});

interface Out {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Async spawn: the fake API lives in this process, so it must keep serving while the CLI runs. */
function amboras(args: string[], extraEnv: NodeJS.ProcessEnv = {}, onStderr?: (soFar: string) => void): Promise<Out> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => {
      stderr += d;
      onStderr?.(stderr);
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe.skipIf(!built)('the built executable', () => {
  it('signs in with --no-browser, stores a 0600 file, then runs commands', async () => {
    let visited = false;
    const login = await amboras(['login', '--no-browser'], {}, (soFar) => {
      const url = /http:\/\/\S+\/o\/authz\?\S+/.exec(soFar)?.[0];
      if (!url || visited) return;
      visited = true;
      void fetch(url, { redirect: 'manual' }).then((r) => fetch(r.headers.get('location')!));
    });
    expect(login.stderr).toContain('Open this URL in a browser');
    expect(login.code).toBe(0);
    expect(login.stdout).toMatch(/^Signed in to /);
    expect(statSync(join(dir, 'config', 'amboras', 'credentials.json')).mode & 0o777).toBe(0o600);

    const list = await amboras(['orders', 'list', '--limit', '2', '--json']);
    expect(list.code).toBe(0);
    expect(list.stderr).toBe('');
    expect(JSON.parse(list.stdout)).toEqual({ ran: 'orders.orders.list', params: { limit: 2 }, store_id: null });

    const who = await amboras(['whoami', '--verbose']);
    expect(who.stdout).toContain('Stored in:      file ');
    for (const secret of api.issued) expect(login.stderr + list.stdout + who.stdout + who.stderr).not.toContain(secret);
  });

  it('exit codes are the process exit codes', async () => {
    expect((await amboras(['--version'])).code).toBe(0);
    const write = await amboras(['products', 'products', 'create', '-p', 'title=Mug']); // stdin is not a terminal
    expect(write.code).toBe(2);
    expect(write.stderr).toContain('Pass --yes');
    expect((await amboras(['products', 'products', 'create', '-p', 'title=Mug', '--yes'])).code).toBe(0);
    expect((await amboras(['nonsense'])).code).toBe(2);
    expect((await amboras(['orders', 'list'], { XDG_CONFIG_HOME: join(dir, 'empty') })).code).toBe(3);
    expect((await amboras(['orders', 'list', '--api-url', 'http://127.0.0.1:9'], { AMBORAS_TOKEN: 'x', XDG_CACHE_HOME: join(dir, 'c2') })).code).toBe(5);
  });

  it('a failed command keeps its exit code when the reader of its output has gone, and a cut-off read is not an error', async () => {
    if (process.platform === 'win32') return;
    const { execFile } = await import('node:child_process');
    const sh = (script: string): Promise<string> =>
      new Promise((done, fail) => execFile('/bin/sh', ['-c', script], { env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'empty'), XDG_CACHE_HOME: join(dir, 'c3'), AMBORAS_NO_KEYRING: '1', AMBORAS_API_URL: 'http://127.0.0.1:9' } }, (e, out) => (e ? fail(e) : done(out.trim()))));
    const cli = join(process.cwd(), 'dist/cli.js');
    // The reader (`true`) is gone before the command ends; the command (a usage error) wrote nothing to stdout.
    expect(await sh(`(sleep 0.3; "${process.execPath}" "${cli}" --timeout x whoami 2>/dev/null; echo $? >"${dir}/st") | true; cat "${dir}/st"`)).toBe('2');
    // A reader that takes one line and leaves: exit 0, nothing on stderr.
    expect(await sh(`("${process.execPath}" "${cli}" --help 2>"${dir}/err"; echo $? >"${dir}/st2") | head -1 >/dev/null; cat "${dir}/st2" "${dir}/err"`)).toBe('0');
  });

  it('completion scripts are valid shell and complete from the cache at Tab time', async () => {
    for (const shell of ['bash', 'zsh']) {
      const script = (await amboras(['completion', shell])).stdout;
      expect(script).not.toContain('orders'); // static: no word of the action list is in the script
      const file = join(dir, `completion.${shell}`);
      writeFileSync(file, script);
      const check = spawnSync(shell, ['-n', file]);
      if (check.error) continue; // that shell is not installed here
      expect(check.stderr.toString()).toBe('');
      expect(check.status).toBe(0);
    }
    // bash: load it and ask for completions the way readline would
    const probe = `source "${join(dir, 'completion.bash')}"; amboras() { "${process.execPath}" "${bin}" "$@"; }; COMP_WORDS=(amboras orders orders c); COMP_CWORD=3; _amboras; echo "\${COMPREPLY[*]}"`;
    const out = spawnSync('bash', ['-c', probe], { env: { ...env } });
    if (!out.error) expect(out.stdout.toString().trim()).toBe('count create cancel');
  });
});
