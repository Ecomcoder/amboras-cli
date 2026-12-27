/** Exit codes. Documented in the README; scripts depend on them. */
export const EXIT = {
  OK: 0,
  ACTION_FAILED: 1,
  USAGE: 2,
  AUTH: 3,
  RATE_LIMITED: 4,
  NETWORK: 5,
} as const;

export interface ApiErrorBody {
  error: { code: string; message: string; [k: string]: unknown };
}

/** The one error type the CLI throws on purpose. `main` turns it into stderr output + an exit code. */
export class CliError extends Error {
  readonly exitCode: number;
  readonly code: string;
  /** The API's own `{ error }` body when the failure came from the server. */
  readonly body?: ApiErrorBody;
  readonly status?: number;
  /** Extra human lines printed after `error:` / `code:` (never in --json mode). */
  readonly hints: string[];

  constructor(
    exitCode: number,
    code: string,
    message: string,
    extra: { body?: ApiErrorBody; status?: number; hints?: string[] } = {},
  ) {
    super(message);
    this.exitCode = exitCode;
    this.code = code;
    this.body = extra.body;
    this.status = extra.status;
    this.hints = extra.hints ?? [];
  }
}

export const usage = (message: string, hints: string[] = []): CliError =>
  new CliError(EXIT.USAGE, 'usage', message, { hints });

export const notSignedIn = (message = 'not signed in', hints = ['Run `amboras login`.']): CliError =>
  new CliError(EXIT.AUTH, 'not_signed_in', message, { hints });
