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
  /** Reads all of stdin (for `--params-file -`). */
  readStdin(): Promise<string>;
  /** Prints `question` on stderr and reads one line from the terminal. */
  prompt(question: string): Promise<string>;
  openBrowser(url: string): Promise<void>;
  now(): number;
  platform: NodeJS.Platform;
  homedir: string;
  /** Tests only: stands in for the OS keychain. Absent in the real program, which loads `@napi-rs/keyring`. */
  keyring?(account: string): KeyringEntry | undefined;
}

const ESCAPE_SEQUENCES = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]?|\x9b[0-?]*[ -\/]*[@-~]/g;
// C0 without \t \n, DEL, C1, and the Unicode bidi overrides / isolates that reorder what is displayed.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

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
 * sequence), but writes DEL and C1 (0x80-0x9f, which some terminals act on) as they are: those are
 * written as \\u escapes here. The document still parses to the same value. `--json` output does
 * not come through here: it stays byte-exact.
 */
export function terminalJson(value: unknown, indent?: number): string {
    return (JSON.stringify(value, null, indent) ?? 'null').replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export async function defaultIO(): Promise<IO> {
  const os = await import('node:os');
  return {
    env: process.env,
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    stdinIsTTY: Boolean(process.stdin.isTTY),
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
    platform: process.platform,
    homedir: os.homedir(),
  };
}

type Spawn = typeof import('node:child_process').spawn;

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
