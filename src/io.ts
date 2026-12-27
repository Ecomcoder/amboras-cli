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
    openBrowser,
    now: () => Date.now(),
    platform: process.platform,
    homedir: os.homedir(),
  };
}

/** A tiny own opener (no dependency). Failure is silent: the URL is always printed as well. */
async function openBrowser(url: string): Promise<void> {
  const { spawn } = await import('node:child_process');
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
