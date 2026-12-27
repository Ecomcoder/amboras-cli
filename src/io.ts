import { isSecureUrl } from './paths.js';

/** The slice of an OS keychain entry the CLI uses (`@napi-rs/keyring`'s `Entry`). */
export interface KeyringEntry {
  getPassword(): string | null;
  setPassword(value: string): void;
  deletePassword(): boolean;
}

/**
 * Everything the CLI touches outside its own memory goes through this object, so the tests can run
 * the whole program in-process: captured stdout/stderr, a fake TTY, a stubbed browser, a fake clock.
 */
export interface IO {
  env: Record<string, string | undefined>;
  /** stdout: data only. */
  out(text: string): void;
  /** stderr: messages, prompts, errors, verbose logs. */
  err(text: string): void;
  stdoutIsTTY: boolean;
  stdinIsTTY: boolean;
  /** Notices that nobody asked for (a newer version exists) are printed only when this is true. */
  stderrIsTTY?: boolean;
  /**
   * Starts the daily version check as a detached process (update.ts); resolved once the process is
   * started, never waiting for what it does. Absent: no check is ever started.
   */
  startUpdateCheck?(): void | Promise<void>;
  /** The newest released version of this package, from the public npm registry. Only the check's own process calls it. */
  latestVersion?(): Promise<string | undefined>;
  /** Reads all of stdin (for `--params-file -`). */
  readStdin(): Promise<string>;
  /** Prints `question` on stderr and reads one line from the terminal. */
  prompt(question: string): Promise<string>;
  openBrowser(url: string): Promise<void>;
  now(): number;
  /** Width of the terminal on stdout, when it is one. */
  columns?: number;
  platform: NodeJS.Platform;
  homedir: string;
  /** Tests only: stands in for the OS keychain. Absent in the real program, which loads `@napi-rs/keyring`. */
  keyring?(account: string): KeyringEntry | undefined;
}

const ESCAPE_SEQUENCES = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]?|\x9b[0-?]*[ -\/]*[@-~]/g;
// C0 without \t \n, DEL, C1, and the Unicode characters that reorder or hide what is displayed: bidi
// marks, overrides and isolates (U+061C, U+200E/F, U+202A-E, U+2066-9), the line and paragraph
// separators (U+2028/9), zero-width and invisible characters (U+200B-D, U+2060-5, U+FEFF) and the
// tag characters (U+E0000-E007F).
const INVISIBLE = String.raw`\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}`;
const CONTROLS = new RegExp(`[\\x00-\\x08\\x0b-\\x1f${INVISIBLE}]`, 'gu');
const JSON_UNESCAPED = new RegExp(`[${INVISIBLE}]`, 'gu');

/**
 * Makes a server-provided string safe to write to a terminal: escape sequences are removed whole,
 * then every remaining control character. Tabs and newlines survive only with `multiline`; without
 * it they become spaces, so the text cannot start a line of its own (a fake prompt, a fake
 * `code:` line). Every print site of text the CLI did not write itself goes through here.
 */
export function clean(text: unknown, opts: { multiline?: boolean } = {}): string {
  const s = String(text).replace(ESCAPE_SEQUENCES, '').replace(/\r\n?/g, '\n').replace(CONTROLS, '');
  return opts.multiline ? s : s.replace(/[\t\n]+/g, ' ');
}

/**
 * JSON for a person's terminal. JSON.stringify already escapes C0 (so ESC can never start a
 * sequence), but writes DEL, C1 (0x80-0x9f, which some terminals act on) and the invisible and
 * reordering Unicode characters as they are: those are written as \\u escapes here. The document
 * still parses to the same value: a character outside the BMP (the tag characters) becomes its
 * surrogate pair, as JSON writes it. `--json` output does not come through here: it stays byte-exact.
 *
 * `display`: the text is only ever read by a person (a terminal, help text), never parsed. Such a
 * character is then one visible code point escape, `\\u{e0041}`, instead of two surrogate halves.
 */
export function terminalJson(value: unknown, indent?: number, display = false): string {
  const unit = (code: number): string => '\\u' + code.toString(16).padStart(4, '0');
  const escape = (c: string): string => (display && c.length > 1 ? `\\u{${c.codePointAt(0)!.toString(16)}}` : Array.from({ length: c.length }, (_, i) => unit(c.charCodeAt(i))).join(''));
  return (JSON.stringify(value, null, indent) ?? 'null').replace(JSON_UNESCAPED, escape);
}

export async function defaultIO(): Promise<IO> {
  const os = await import('node:os');
  return {
    env: process.env,
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stderrIsTTY: Boolean(process.stderr.isTTY),
    startUpdateCheck: () => startUpdateCheck(),
    async latestVersion() {
      const { LATEST_URL } = await import('./update.js');
      // A public document: no credentials, no redirects, and a ceiling on the wait.
      const res = await fetch(LATEST_URL, { signal: AbortSignal.timeout(5_000), redirect: 'error', headers: { accept: 'application/json' } });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { version?: unknown } | null;
      return typeof body?.version === 'string' ? body.version : undefined;
    },
    async readStdin() {
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    },
    async prompt(question) {
      const readline = await import('node:readline/promises');
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    openBrowser: (url) => openBrowser(url),
    now: () => Date.now(),
    columns: process.stdout.columns,
    platform: process.platform,
    homedir: os.homedir(),
  };
}

type Spawn = typeof import('node:child_process').spawn;

/**
 * The daily version check, as its own process: detached and unwatched, so a slow, blocked or failing
 * registry costs the command nothing, not even at exit. Resolved once the process is started (the
 * caller exits right after). Never rejects.
 */
export async function startUpdateCheck(spawnImpl?: Spawn): Promise<void> {
  try {
    const [{ spawn }, { fileURLToPath }, { tmpdir }, { UPDATE_CHECK_COMMAND }] = await Promise.all([
      import('node:child_process'),
      import('node:url'),
      import('node:os'),
      import('./update.js'),
    ]);
    // cwd: the child must not hold the caller's directory open (it can outlive the command by seconds).
    // The temp directory, because it exists on every machine (a home directory may not).
    const child = (spawnImpl ?? spawn)(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url)), UPDATE_CHECK_COMMAND], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: tmpdir(),
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // no check today
  }
}

/**
 * A tiny own opener (no dependency). Failure is silent: the URL is always printed as well.
 * The URL comes from server metadata, and the system opener runs whatever handler a scheme has
 * (`file:`, `smb:`, an app's own scheme), so anything but https (or http to this machine) is
 * refused before a process is started.
 */
export async function openBrowser(url: string, spawnImpl?: Spawn): Promise<void> {
  if (!isSecureUrl(url)) return;
  const spawn = spawnImpl ?? (await import('node:child_process')).spawn;
  const [cmd, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  await new Promise<void>((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.on('error', () => resolve());
      child.on('spawn', () => resolve());
      child.unref();
    } catch {
      resolve();
    }
  });
}
