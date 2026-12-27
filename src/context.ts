import type { IO } from './io.js';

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
}

/**
 * A message for the human on stderr (warnings, progress). Silenced by --quiet. With --json these
 * still print, before the error document: the `{error}` JSON is always the LAST line of stderr, and
 * `--json --quiet` leaves it as the only one. Errors do not go through here.
 */
export function note(ctx: Ctx, text: string): void {
  if (!ctx.flags.quiet) ctx.io.err(text + '\n');
}

export function printJson(ctx: Ctx, data: unknown): void {
  ctx.io.out(JSON.stringify(data === undefined ? null : data, null, 2) + '\n');
}

/** Help text on stdout; section headings in bold when colour is on (a terminal, no NO_COLOR, no --no-color). */
export function printHelp(ctx: Ctx, text: string): void {
  ctx.io.out(ctx.flags.color ? text.replace(/^(Usage:|[A-Z][A-Za-z ]*(?: \(.*\))?:)/gm, '\x1b[1m$1\x1b[0m') : text);
}
