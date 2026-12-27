import { clean, terminalJson, type IO } from './io.js';

export interface GlobalFlags {
  json: boolean;
  store?: string;
  /** Where the store id came from, for `whoami`. */
  storeSource?: 'flag' | 'env' | 'config';
  apiUrl: string;
  yes: boolean;
  color: boolean;
  quiet: boolean;
  verbose: boolean;
  timeoutMs: number;
  /** True when --timeout was passed (login then uses it for the browser wait as well). */
  timeoutExplicit: boolean;
}

export interface Ctx {
  io: IO;
  flags: GlobalFlags;
  /** Set once this process has asked the API for the action list, so it never asks (or warns) twice. */
  syncAttempted?: boolean;
  /**
   * Set when the action list in use is older than its normal lifetime and could not be refreshed
   * (or is the bundled one): what it says about an action's mode is then not taken on trust.
   */
  listUnverified?: boolean;
  /** Kinds of warning already printed by this process (see `warnOnce`). */
  warned?: Set<string>;
}

/**
 * A message for the human on stderr (warnings, progress). Silenced by --quiet. With --json these
 * still print, before the error document: the `{error}` JSON is always the LAST line of stderr, and
 * `--json --quiet` leaves it as the only one. Errors do not go through here.
 */
export function note(ctx: Ctx, text: string): void {
  // Notes often quote the server (an error message inside a warning): one line, no control characters.
  if (!ctx.flags.quiet) ctx.io.err(clean(text) + '\n');
}

/** A warning that is printed at most once per run, however many files or retries trigger it. */
export function warnOnce(ctx: Ctx, kind: string, text: string): void {
  if ((ctx.warned ??= new Set()).has(kind)) return;
  ctx.warned.add(kind);
  note(ctx, text);
}

/**
 * The result on stdout. With --json it is JSON.stringify's bytes, untouched (it escapes C0, so a
 * consumer gets exactly the server's value). Without it a person is reading a terminal: DEL and C1,
 * which JSON.stringify leaves raw, are written as \\u escapes.
 */
export function printJson(ctx: Ctx, data: unknown): void {
  const value = data === undefined ? null : data;
  ctx.io.out((ctx.flags.json ? JSON.stringify(value, null, 2) : terminalJson(value, 2)) + '\n');
}

/** Help text on stdout; section headings in bold when colour is on (a terminal, no NO_COLOR, no --no-color). */
export function printHelp(ctx: Ctx, input: string): void {
  const text = clean(input, { multiline: true }); // the builders clean each server field; this is the backstop
  ctx.io.out(ctx.flags.color ? text.replace(/^(Usage:|[A-Z][A-Za-z ]*(?: \(.*\))?:)/gm, '\x1b[1m$1\x1b[0m') : text);
}
