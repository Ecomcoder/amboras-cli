import { readFile } from 'node:fs/promises';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { ensureList, fetchHelp, isActionName, readHelp, readList, readListForHelp, syncList, clearHostCache, type Action, type ActionList } from './cache.js';
import { note, OUTPUT_FORMATS, printHelp, printJson, printResult, type Ctx, type GlobalFlags, type OutputFormat } from './context.js';
import { CliError, EXIT, usage } from './errors.js';
import { actionHelp, CORE_COMMANDS, CORE_HELP, flag, groupHelp, table, topHelp } from './help.js';
import { clean, terminalJson, type IO } from './io.js';
import { DEFAULT_API_URL, hostKey, isStoreId, normalizeApiUrl } from './paths.js';
import { children, commandFor, resolve, suggest } from './tree.js';

type Options = NonNullable<ParseArgsConfig['options']>;

export const GLOBAL_OPTIONS: Options = {
  json: { type: 'boolean' },
  output: { type: 'string', short: 'o' },
  fields: { type: 'string' },
  store: { type: 'string' },
  'api-url': { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  'no-color': { type: 'boolean' },
  quiet: { type: 'boolean', short: 'q' },
  verbose: { type: 'boolean' },
  timeout: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'V' },
};
/** Global flags that take a value: skipped (with their value) when looking for the command word. */
const VALUE_GLOBALS = new Set(['--store', '--api-url', '--timeout', '--output', '-o', '--fields']);

export const PARAM_OPTIONS: Options = {
  param: { type: 'string', short: 'p', multiple: true },
  params: { type: 'string', multiple: true },
  'params-file': { type: 'string', multiple: true },
};
const COMMAND_OPTIONS = table<Options>({
  login: { scope: { type: 'string' }, 'no-browser': { type: 'boolean' } },
  actions: { tool: { type: 'string' }, search: { type: 'string' } },
  run: PARAM_OPTIONS,
});

const BOOLEAN_WORDS = table<boolean>({ true: true, '1': true, yes: true, false: false, '0': false, no: false });

/** Where a parameter came from, kept in command-line order: later sources override earlier ones. */
type ParamOp =
  | { kind: 'pair'; raw: string }
  | { kind: 'json'; raw: string }
  | { kind: 'file'; path: string }
  | { kind: 'flag'; key: string; value: string | true };

interface Parsed {
  /** The command word (`login`, or an area such as `orders`); undefined for bare `amboras`. */
  command?: string;
  dynamic: boolean;
  positionals: string[];
  values: Record<string, string | boolean>;
  ops: ParamOp[];
  help: boolean;
}

function findCommand(argv: string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') return i + 1 < argv.length ? i + 1 : -1;
    if (a.startsWith('-')) {
      if (VALUE_GLOBALS.has(a)) i++;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * Two passes, because commands are discovered at runtime: first find the command word, then parse
 * with that command's flags. After a store command (or `run`), an unknown `--name value` is a
 * parameter; everywhere else an unknown flag is an error.
 */
function parse(input: string[]): Parsed {
  let argv = input;
  let help = false;
  let at = findCommand(argv);
  if (at >= 0 && argv[at] === 'help') {
    help = true;
    argv = argv.toSpliced(at, 1);
    at = findCommand(argv);
  }
  const command = at >= 0 ? argv[at] : undefined;
  const dynamic = command !== undefined && !(command in CORE_COMMANDS);
  const takesParams = dynamic || command === 'run';
  // No prototype: `--constructor` or `--__proto__` must look up as "not one of ours", like any other unknown flag.
  const options: Options = table({ ...GLOBAL_OPTIONS, ...(dynamic ? PARAM_OPTIONS : (COMMAND_OPTIONS[command ?? ''] ?? {})) });
  const { tokens } = parseArgs({ args: argv, options, strict: false, allowPositionals: true, tokens: true });

  const out: Parsed = { command, dynamic, positionals: [], values: table({}), ops: [], help };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'positional') out.positionals.push(t.value);
    if (t.kind !== 'option') continue;
    const def = options[t.name];
    if (def?.type === 'string') {
      if (t.value === undefined) throw usage(`${t.rawName} needs a value`);
      if (t.name === 'param') out.ops.push({ kind: 'pair', raw: t.value });
      else if (t.name === 'params') out.ops.push({ kind: 'json', raw: t.value });
      else if (t.name === 'params-file') out.ops.push({ kind: 'file', path: t.value });
      else out.values[t.name] = t.value;
    } else if (def) {
      // A boolean flag may carry a value (`--yes=false`): it is honoured, never read as "present, so true".
      const given = t.value === undefined ? true : BOOLEAN_WORDS[t.value.toLowerCase()];
      if (given === undefined) throw usage(`${t.rawName} is on or off: it takes no value other than true, false, 1, 0, yes or no`);
      out.values[t.name] = given;
    } else if (takesParams && t.rawName.startsWith('--')) {
      let value: string | true = true;
      const next = tokens[i + 1];
      if (t.value !== undefined) value = t.value;
      else if (next?.kind === 'positional' && next.index === t.index + 1) {
        value = next.value;
        i++;
      }
      out.ops.push({ kind: 'flag', key: t.name, value });
    } else {
      const known = Object.keys(options).map((o) => `--${o}`);
      const near = suggest(t.rawName, known, 1);
      throw usage(`unknown flag ${t.rawName}`, near.length ? [`Did you mean ${near[0]}?`] : []);
    }
  }
  if (command !== undefined) out.positionals.shift(); // the command word itself
  if (out.values.help) out.help = true;
  return out;
}

const jsonOrString = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Refuses a parameter name that could reach an object's prototype, here or in whatever parses the
 * request next: at the top level, in any dotted segment of the name, and at any depth of a JSON
 * value. Assigning `__proto__` on a plain object sets its prototype and the parameter silently
 * vanishes from the request; that is an error the user must see, not a dropped parameter.
 */
function checkKeys(value: unknown, from: string): void {
  if (typeof value !== 'object' || value === null) return;
  if (Array.isArray(value)) {
    for (const v of value) checkKeys(v, from);
    return;
  }
  for (const key of Object.keys(value)) {
    checkKey(key, from);
    checkKeys((value as Record<string, unknown>)[key], from);
  }
}

function checkKey(key: string, from: string): void {
  if (key.split('.').some((part) => FORBIDDEN_KEYS.has(part))) throw usage(`${from}: "${key}" is not allowed as a parameter name`);
}

async function buildParams(ctx: Ctx, ops: ParamOp[]): Promise<Record<string, unknown>> {
  // No prototype: no name, whatever it is, can be anything but an own property of this object.
  const params = Object.create(null) as Record<string, unknown>;
  const set = (key: string, value: unknown, from: string): void => {
    checkKey(key, from);
    checkKeys(value, from);
    params[key] = value;
  };
  const merge = (raw: string, from: string): void => {
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch (e) {
      throw usage(`${from} is not valid JSON: ${(e as Error).message}`);
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw usage(`${from} must be a JSON object`);
    for (const key of Object.keys(v)) set(key, (v as Record<string, unknown>)[key], from);
  };
  for (const op of ops) {
    if (op.kind === 'pair') {
      const eq = op.raw.indexOf('=');
      if (eq <= 0) throw usage(`--param expects key=value, got "${op.raw}"`);
      set(op.raw.slice(0, eq), jsonOrString(op.raw.slice(eq + 1)), '--param');
    } else if (op.kind === 'json') {
      merge(op.raw, '--params');
    } else if (op.kind === 'file') {
      let text: string;
      if (op.path === '-') text = await ctx.io.readStdin();
      else {
        try {
          text = await readFile(op.path, 'utf8');
        } catch (e) {
          throw usage(`cannot read --params-file ${op.path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
        }
      }
      merge(text, op.path === '-' ? 'stdin' : op.path);
    } else {
      set(op.key, op.value === true ? true : jsonOrString(op.value), `--${op.key}`);
    }
  }
  return params;
}

async function version(): Promise<string> {
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}

/**
 * `lenient`: help or the version was asked for, which a bad --output value must not stop.
 * `silent`: no warning may be printed (shell completion).
 */
async function buildFlags(io: IO, v: Record<string, string | boolean>, opts: { lenient?: boolean; silent?: boolean } = {}): Promise<GlobalFlags> {
  let apiUrl: string;
  try {
    apiUrl = normalizeApiUrl(typeof v['api-url'] === 'string' ? v['api-url'] : (io.env.AMBORAS_API_URL || DEFAULT_API_URL));
  } catch (e) {
    throw usage(`--api-url / AMBORAS_API_URL: ${(e as Error).message}`);
  }
  let timeoutMs = 120_000;
  if (typeof v.timeout === 'string') {
    const secs = Number(v.timeout);
    if (!Number.isFinite(secs) || secs <= 0) throw usage(`--timeout expects a number of seconds, got "${v.timeout}"`);
    timeoutMs = secs * 1000;
  }
  let store: string | undefined;
  let storeSource: GlobalFlags['storeSource'];
  if (typeof v.store === 'string') [store, storeSource] = [v.store, 'flag'];
  else if (io.env.AMBORAS_STORE) [store, storeSource] = [io.env.AMBORAS_STORE, 'env'];
  else {
    const { readConfig } = await import('./storage.js');
    const saved = (await readConfig(io)).default_store?.[hostKey(apiUrl)];
    if (typeof saved === 'string' && isStoreId(saved)) [store, storeSource] = [saved, 'config']; // a damaged entry is no default
  }
  // A store id is a UUID. It names a cache directory and goes into requests: nothing else is accepted.
  if (store !== undefined && !isStoreId(store)) {
    throw usage(`${storeSource === 'flag' ? '--store' : 'AMBORAS_STORE'}: a store id is a UUID such as 0b9e6c1e-2f4a-4d7b-9a3c-5e8f7a6b1c2d`, ['`amboras stores` lists the stores of this connection.']);
  }
  // --json is --output json. Not asked for at all: a table for a person, JSON for a pipe.
  const format = (raw: string): OutputFormat | undefined => OUTPUT_FORMATS.find((o) => o === raw.toLowerCase());
  let asked = typeof v.output === 'string' ? format(v.output) : undefined;
  if (typeof v.output === 'string' && !asked && !opts.lenient) throw usage(`--output expects table, json or yaml, got "${v.output}"`);
  if (v.json === true) {
    if (asked !== undefined && asked !== 'json') throw usage(`--json and --output ${asked} cannot both be given`);
    asked = 'json';
  }
  if (asked === undefined && v.json !== false && io.env.AMBORAS_OUTPUT) {
    // A bad value in the environment is not this command's mistake: say so once and carry on with the default.
    asked = format(io.env.AMBORAS_OUTPUT);
    if (!asked && !opts.silent && v.quiet !== true) io.err(`warning: AMBORAS_OUTPUT expects table, json or yaml, got "${clean(io.env.AMBORAS_OUTPUT)}"; using the default\n`);
  }
  const fields = typeof v.fields === 'string' ? v.fields.split(',').map((f) => f.trim()).filter(Boolean) : undefined;
  if (fields && !fields.length) throw usage('--fields expects a comma-separated list of field names, such as id,title,variants.sku');
  return {
    json: asked === 'json',
    output: asked ?? (io.stdoutIsTTY ? 'table' : 'json'),
    fields,
    store,
    storeSource,
    apiUrl,
    yes: v.yes === true,
    color: v['no-color'] !== true && !io.env.NO_COLOR && io.stdoutIsTTY && io.env.TERM !== 'dumb',
    quiet: v.quiet === true,
    verbose: v.verbose === true,
    timeoutMs,
    timeoutExplicit: typeof v.timeout === 'string',
  };
}

const block = (message: string): string => clean(message, { multiline: true }).replace(/\n+/g, '\n  ').trimEnd();

/** Runs the CLI. Returns the exit code; never calls process.exit, so tests can run it in-process. */
export async function run(argv: string[], io: IO): Promise<number> {
  // Until the flags are parsed: was JSON asked for? (An error in the flags themselves is printed that way too.)
  // Set once the flags are known and this run may tell the user about a newer version (update.ts).
  let notify = false;
  let code: number | undefined;
  let json = argv.some((a, i) => /^--json(=(true|1|yes))?$/i.test(a) || /^(--output|-o)=json$/i.test(a) || ((a === '--output' || a === '-o') && argv[i + 1]?.toLowerCase() === 'json'));
  try {
    await (await import('./storage.js')).tightenDirs(io);
    if (argv[0] === '__complete') return await completeCommand(argv.slice(1), io);
    if (argv[0] === '__update-check') {
      await (await import('./update.js')).runUpdateCheck(io); // the detached daily check: no output, always 0
      return EXIT.OK;
    }
    const parsed = parse(argv);
    const flags = await buildFlags(io, parsed.values, { lenient: parsed.help || (parsed.values.version === true && !parsed.command) });
    json = flags.json;
    // Only a terminal session pays for the import.
    notify = Boolean(io.stderrIsTTY && io.startUpdateCheck) && (await import('./update.js')).updatesEnabled(io, { json: flags.json, quiet: flags.quiet, command: parsed.command });
    code = await dispatch({ io, flags }, parsed);
    return code;
  } catch (e) {
    if (e instanceof CliError) {
      // The message, code and hints may quote the server (API errors, store names, OAuth `error` /
      // `error_description`): this is the one place they reach the terminal.
      if (json) io.err(terminalJson(e.body ?? { error: { code: e.code, message: e.message } }) + '\n');
      // A message may have several lines; the later ones are indented, so none can pose as a line of ours.
      else io.err(`error: ${block(e.message)}\ncode: ${clean(e.code)}\n${e.hints.map((h) => clean(h) + '\n').join('')}`);
      return e.exitCode;
    }
    const message = e instanceof Error ? e.message : String(e);
    if (json) io.err(terminalJson({ error: { code: 'internal', message } }) + '\n');
    else io.err(`error: ${block(message)}\ncode: internal\n`);
    return EXIT.ACTION_FAILED;
  } finally {
    // After everything else. A failed command starts the check too, but only a successful one
    // prints the notice: an error stays the last thing on the screen.
    if (notify) {
      const notice = await (await import('./update.js')).updateNotice(io, await version(), code === EXIT.OK);
      if (notice) io.err(notice);
    }
  }
}

async function dispatch(ctx: Ctx, p: Parsed): Promise<number> {
  const { io } = ctx;
  if (p.values.version && !p.command) {
    io.out((await version()) + '\n');
    return EXIT.OK;
  }
  if (!p.command) {
    printHelp(ctx, topHelp(await readListForHelp(ctx), await version()));
    return EXIT.OK;
  }
  // `--all` with help: also list what the API does not offer (after a store command it is not one of our flags, so it arrives as a parameter).
  const all = p.ops.some((op) => op.kind === 'flag' && op.key === 'all' && op.value === true);
  if (p.dynamic) return p.help ? dynamicHelp(ctx, [p.command, ...p.positionals], all) : dynamicRun(ctx, [p.command, ...p.positionals], p.ops);

  if (p.help && !(p.command === 'run' && p.positionals.length)) {
    printHelp(ctx, CORE_HELP[p.command]! + '\n');
    return EXIT.OK;
  }
  const noArgs = (max = 0): void => {
    if (p.positionals.length > max) throw usage(`unexpected argument "${p.positionals[max]}"`, [`See \`amboras ${p.command} --help\`.`]);
  };
  switch (p.command) {
    case 'help':
      printHelp(ctx, topHelp(await readListForHelp(ctx), await version()));
      return EXIT.OK;
    case 'login':
      noArgs();
      return loginCommand(ctx, p);
    case 'logout':
      noArgs();
      return logoutCommand(ctx);
    case 'whoami':
      noArgs();
      return whoamiCommand(ctx);
    case 'stores':
      return storesCommand(ctx, p);
    case 'actions':
      return actionsCommand(ctx, p);
    case 'describe': {
      noArgs(1);
      const name = p.positionals[0];
      if (!name) throw usage('describe needs an action name', ['Example: amboras describe orders.orders.list']);
      if (!isActionName(name)) throw usage(`"${name}" is not an action name (area.resource.verb)`, ['Example: amboras describe orders.orders.list']);
      const list = await readListForHelp(ctx);
      const action = list?.actions.find((a) => a.name === name) ?? { name };
      return showActionHelp(ctx, action, list, true);
    }
    case 'run': {
      noArgs(1);
      const name = p.positionals[0];
      if (!name) throw usage('run needs an action name', ['Example: amboras run orders.orders.list -p limit=5']);
      if (!isActionName(name)) throw usage(`"${name}" is not an action name (area.resource.verb)`, ['Example: amboras run orders.orders.list -p limit=5']);
      if (p.help) return dynamicHelp(ctx, name.split('.'), all);
      let list = await listForRun(ctx);
      let action = list.actions.find((a) => a.name === name);
      if (!action && !ctx.syncAttempted) {
        list = await listForRun(ctx, true);
        action = list.actions.find((a) => a.name === name);
      }
      if (!action) {
        const near = suggest(name, list.actions.map((a) => a.name));
        throw usage(`no action named "${name}"`, [near.length ? `Did you mean: ${near.join(', ')}?` : 'See `amboras actions --search <text>`.']);
      }
      return runAction(ctx, action, p.ops);
    }
    case 'completion': {
      noArgs(1);
      const { completionScript } = await import('./completion.js');
      const script = completionScript(p.positionals[0] ?? '');
      if (!script) throw usage('completion needs a shell: bash, zsh or fish');
      io.out(script);
      return EXIT.OK;
    }
  }
  throw usage(`unknown command "${p.command}"`);
}

// ── store commands (discovered from the action list) ───────────────────────────────────────────────

async function listForRun(ctx: Ctx, force = false): Promise<ActionList> {
  const fresh = await readList(ctx);
  const due = force || !fresh || ctx.io.now() - fresh.checked_at >= 60 * 60_000;
  if (due) ctx.syncAttempted = true;
  // A forced retry (an unknown name on a fresh cache) is a guess: if it fails, the cache stands, quietly.
  return ensureList(ctx, { force, silent: force });
}

function unknownCommand(words: string[], list: ActionList | undefined): CliError {
  const actions = list?.actions ?? [];
  // the deepest prefix that exists; the word after it is the mistyped one
  let depth = 0;
  while (depth < words.length && children(actions, words.slice(0, depth)).includes(words[depth]!)) depth++;
  const bad = words[depth] ?? words.at(-1)!;
  const candidates = [...children(actions, words.slice(0, depth)), ...(depth === 0 ? Object.keys(CORE_COMMANDS) : [])];
  if (depth === 1) candidates.push(...children(actions, [words[0]!, words[0]!])); // short-form verbs
  const near = suggest(bad, new Set(candidates));
  const hints: string[] = [];
  if (near.length) hints.push(`Did you mean: ${near.map((n) => `amboras ${[...words.slice(0, depth), n].join(' ')}`).join(', ')}?`);
  if (!list) hints.push('No action list is cached yet. Run `amboras login`, then `amboras actions sync`.');
  hints.push(`See \`amboras ${depth ? words.slice(0, depth).join(' ') + ' ' : ''}--help\`.`);
  return usage(`unknown command "amboras ${words.slice(0, depth + 1).join(' ')}"`, hints);
}

/** Help for an area, a resource or an action. Reads the action list from disk only. */
async function dynamicHelp(ctx: Ctx, words: string[], all = false): Promise<number> {
  const list = await readListForHelp(ctx);
  const r = list ? resolve(list.actions, words) : { kind: 'none' as const };
  if (r.kind === 'action') return showActionHelp(ctx, r.action, list, false);
  if (r.kind === 'group') {
    if (ctx.flags.json) printJson(ctx, r.actions);
    else printHelp(ctx, groupHelp(list!.actions, r.prefix, { all, width: ctx.io.columns }));
    return EXIT.OK;
  }
  throw unknownCommand(words, list);
}

async function showActionHelp(ctx: Ctx, action: Action | { name: string }, list: ActionList | undefined, strict: boolean): Promise<number> {
  let data = await readHelp(ctx, action.name, list);
  if (data === undefined) {
    try {
      // `--help` must stay quick: a short wait, then fall back to what the cached list says.
      data = await fetchHelp(ctx, action.name, list, strict ? undefined : Math.min(ctx.flags.timeoutMs, 10_000));
    } catch (e) {
      if (strict || !(e instanceof CliError)) throw e;
      note(ctx, `note: could not fetch this action's parameters (${e.message}); showing the summary from the ${list?.snapshot ? 'bundled' : 'cached'} list`);
    }
  }
  if (ctx.flags.json) printJson(ctx, data ?? action);
  else printHelp(ctx, actionHelp(action, data));
  return EXIT.OK;
}

async function dynamicRun(ctx: Ctx, words: string[], ops: ParamOp[]): Promise<number> {
  // A typo of a built-in command should say so, not "not signed in" or a network error.
  const offline = await readListForHelp(ctx);
  // The list bundled with the release is not this machine's cache: the server may have gained an
  // area since, so it never decides "unknown command" without asking.
  const cached = offline && !offline.snapshot ? offline : undefined;
  const nearBuiltIn = suggest(words[0]!, Object.keys(CORE_COMMANDS)).length > 0;
  if (cached && nearBuiltIn && !children(cached.actions, []).includes(words[0]!)) throw unknownCommand(words, cached);
  let list: ActionList;
  try {
    list = await listForRun(ctx);
  } catch (e) {
    if (!cached && nearBuiltIn && e instanceof CliError && (e.exitCode === EXIT.AUTH || e.exitCode === EXIT.NETWORK) && !(offline && children(offline.actions, []).includes(words[0]!))) {
      throw unknownCommand(words, offline);
    }
    throw e;
  }
  let r = resolve(list.actions, words);
  if (r.kind === 'none' && !ctx.syncAttempted) {
    list = await listForRun(ctx, true); // the API may have gained this action since the last check
    r = resolve(list.actions, words);
  }
  if (r.kind === 'none') throw unknownCommand(words, list);
  if (r.kind === 'group') {
    throw usage(`"amboras ${words.join(' ')}" is not a complete command`, ['', ...groupHelp(list.actions, r.prefix).trimEnd().split('\n')]);
  }
  return runAction(ctx, r.action, ops);
}

async function runAction(ctx: Ctx, action: Action, ops: ParamOp[]): Promise<number> {
  const params = await buildParams(ctx, ops);
  // Anything whose mode is not exactly the string "read" is a write. The mode comes from the cached
  // list and no request is made to re-check it: the server enforces permissions, this is a convenience.
  // A list that could not be refreshed for 7 days is not trusted to say "read": it asks too.
  const write = action.mode !== 'read';
  if ((write || ctx.listUnverified) && !ctx.flags.yes) {
    const why = write ? 'is a write action' : 'may have changed (the action list is out of date and could not be refreshed)';
    if (!ctx.io.stdinIsTTY) {
      throw usage(`${action.name} ${why} and needs confirmation, but this is not a terminal`, ['Pass --yes to run it without asking.']);
    }
    if (!write) ctx.io.err(`${action.name} ${why}.\n`);
    const answer = await ctx.io.prompt(`Run ${clean(action.name)} in ${clean(ctx.flags.store ?? 'the default store')}? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) throw new CliError(EXIT.USAGE, 'cancelled', 'cancelled; nothing was run');
  }
  return postAction(ctx, action.name, params, ctx.flags.store);
}

/** Runs an action and returns its `data`. */
async function callAction(ctx: Ctx, name: string, params: Record<string, unknown>, store: string | undefined, timeoutMs?: number): Promise<unknown> {
  const { api, apiError } = await import('./session.js');
  const res = await api(ctx, {
    method: 'POST',
    path: `/v1/actions/${encodeURIComponent(name)}`,
    json: store ? { params, store_id: store } : { params },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) throw apiError(res);
  return (res.json as { data?: unknown } | undefined)?.data;
}

async function postAction(ctx: Ctx, name: string, params: Record<string, unknown>, store: string | undefined): Promise<number> {
  printResult(ctx, await callAction(ctx, name, params, store));
  return EXIT.OK;
}

// ── built-in commands ──────────────────────────────────────────────────────────────────────────────

async function loginCommand(ctx: Ctx, p: Parsed): Promise<number> {
  const { login } = await import('./oauth.js');
  if (ctx.io.env.AMBORAS_TOKEN) note(ctx, 'note: AMBORAS_TOKEN is set and will keep taking precedence over this sign-in.');
  const { creds } = await login(ctx, { scope: typeof p.values.scope === 'string' ? p.values.scope : undefined, noBrowser: p.values['no-browser'] === true });
  await clearHostCache(ctx); // another account may see other actions
  const host = new URL(ctx.flags.apiUrl).host;
  let actions: number | undefined;
  if (!ctx.io.env.AMBORAS_TOKEN) {
    try {
      actions = (await syncList(ctx)).list.count; // so help and completion work right away
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      if (e.code === 'store_required') note(ctx, 'This connection serves several stores. Run `amboras stores`, then pass --store <id> or run `amboras stores use <id>`.');
      else note(ctx, `note: signed in, but the action list could not be fetched yet (${e.message}). Run \`amboras actions sync\` later.`);
    }
  }
  if (ctx.flags.json) printJson(ctx, { signed_in: true, api: ctx.flags.apiUrl, expires_at: iso(creds.expires_at), actions: actions ?? null });
  else ctx.io.out(`Signed in to ${host}.${actions !== undefined ? ` ${actions} actions available; try \`amboras --help\`.` : ''}\n`);
  return EXIT.OK;
}

/**
 * Sign out: the tokens are revoked at the sign-in server when it offers that (best effort), then
 * the stored sign-in, the client registration, the default store and the cache of this API origin
 * are removed. "Signed out" is only said when the stored sign-in is really gone.
 */
async function logoutCommand(ctx: Ctx): Promise<number> {
  const { loadCredentials, removeCredentials } = await import('./storage.js');
  const host = hostKey(ctx.flags.apiUrl);
  const stored = await loadCredentials(ctx.io, host);
  let revoked: true | undefined | string;
  if (stored) revoked = await (await import('./oauth.js')).revoke(ctx, stored.creds);
  const left = await removeCredentials(ctx.io, host);
  if (left.length) {
    throw new CliError(EXIT.ACTION_FAILED, 'logout_failed', `not signed out: the stored sign-in could not be removed from ${left.join(' and ')}`, {
      hints: ['It is still stored there. Remove it there yourself, or run `amboras logout` again.'],
    });
  }
  await clearHostCache(ctx);
  if (typeof revoked === 'string') note(ctx, `note: the sign-in was removed from this machine, but could not be revoked at the sign-in server (${revoked}).`);
  if (ctx.io.env.AMBORAS_TOKEN) note(ctx, 'note: AMBORAS_TOKEN is still set, so commands will keep using it.');
  if (ctx.flags.json) printJson(ctx, { signed_in: false, api: ctx.flags.apiUrl, revoked: revoked === true ? true : revoked === undefined ? null : false });
  else ctx.io.out(`Signed out of ${new URL(ctx.flags.apiUrl).host}.\n`);
  return EXIT.OK;
}

const iso = (ms: number | undefined): string | null => (ms === undefined ? null : new Date(ms).toISOString());

async function whoamiCommand(ctx: Ctx): Promise<number> {
  const { peekSession } = await import('./session.js');
  const { credentialsFilePath } = await import('./storage.js');
  const s = await peekSession(ctx);
  const { flags, io } = ctx;
  const expires = s?.creds?.expires_at;
  const storage = !s ? null : s.source === 'env' ? 'environment (AMBORAS_TOKEN)' : s.source === 'keychain' ? 'OS keychain' : `file ${credentialsFilePath(io)}`;
  if (flags.json) {
    printJson(ctx, {
      api: flags.apiUrl,
      signed_in: Boolean(s),
      token_source: s ? (s.source === 'env' ? 'env' : 'stored') : null,
      token_expires_at: iso(expires),
      store: flags.store ?? null,
      store_source: flags.storeSource ?? null,
      ...(flags.verbose ? { credential_storage: storage } : {}),
    });
  } else {
    const left = expires === undefined ? '' : expires <= io.now() ? ' (expired; it is renewed on the next call)' : ` (in ${Math.max(1, Math.round((expires - io.now()) / 60_000))} min)`;
    const from = { flag: '--store', env: 'AMBORAS_STORE', config: 'saved with `amboras stores use`' };
    io.out(
      [
        `API:            ${flags.apiUrl}`,
        `Signed in:      ${s ? (s.source === 'env' ? 'yes, with the token in AMBORAS_TOKEN' : 'yes') : 'no'}`,
        ...(s ? [`Token expires:  ${expires === undefined ? 'unknown' : iso(expires) + left}`] : []),
        `Default store:  ${flags.store ? `${flags.store} (${from[flags.storeSource!]})` : 'none'}`,
        ...(flags.verbose && storage ? [`Stored in:      ${storage}`] : []),
      ].join('\n') + '\n',
    );
  }
  if (!s) {
    note(ctx, 'Run `amboras login` to sign in.');
    return EXIT.AUTH;
  }
  return EXIT.OK;
}

const STORES_ACTION = 'store.connected_stores.list';

interface StoreRow {
  id: string;
  name: string;
  role: string;
  access: string;
  status: string;
}

const STORE_NAME_MAX = 32;
const STORES_LOOKUP_TIMEOUT_MS = 5_000;

/** The stores in a `store.connected_stores.list` answer, or undefined when it has another shape. Entries of the wrong shape are skipped. */
function storeRows(data: unknown): StoreRow[] | undefined {
  const list = Array.isArray(data) ? data : typeof data === 'object' && data !== null ? (data as { stores?: unknown }).stores : undefined;
  if (!Array.isArray(list)) return undefined;
  const text = (v: unknown): string => (typeof v === 'string' ? clean(v) : '');
  const rows: StoreRow[] = [];
  for (const e of list as unknown[]) {
    if (typeof e !== 'object' || e === null) continue;
    const s = e as Record<string, unknown>;
    const id = text(s.store_id) || text(s.id);
    if (!id) continue;
    const name = text(s.name);
    rows.push({ id, name: name.length > STORE_NAME_MAX ? name.slice(0, STORE_NAME_MAX - 1) + '…' : name, role: text(s.role), access: text(s.access), status: text(s.status) });
  }
  return rows;
}

/**
 * `amboras stores` for a person (a terminal, or `--output table`): a table, then at most two lines the CLI writes itself from the
 * structured fields. The server's free-text `note` is written for programs and is shown in the
 * JSON only.
 */
function printStores(ctx: Ctx, data: unknown): void {
  const rows = storeRows(data);
  if (!rows) {
    // Not the shape this version knows: show what came, still without the note.
    const { note: _note, ...rest } = (typeof data === 'object' && data !== null && !Array.isArray(data) ? data : { value: data ?? null }) as Record<string, unknown>;
    printJson(ctx, 'value' in rest && Object.keys(rest).length === 1 ? rest.value : rest);
    return;
  }
  if (!rows.length) {
    note(ctx, 'This connection serves no stores.');
    return;
  }
  const head: StoreRow = { name: 'NAME', id: 'STORE ID', role: 'ROLE', access: 'ACCESS', status: 'STATUS' };
  const cols = ['name', 'id', 'role', 'access', 'status'] as const;
  const width = (c: (typeof cols)[number]): number => Math.max(...[head, ...rows].map((r) => r[c].length));
  const line = (r: StoreRow, mark: string): string => (mark + ' ' + cols.map((c) => r[c].padEnd(width(c))).join('  ')).trimEnd() + '\n';
  ctx.io.out(line(head, ' ') + rows.map((r) => line(r, r.id.toLowerCase() === ctx.flags.store?.toLowerCase() ? '*' : ' ')).join(''));
  const locked = rows.filter((r) => r.status === 'locked').length;
  if (locked) note(ctx, `${locked} ${locked === 1 ? 'store is' : 'stores are'} locked (read-only): over the plan's store limit, or suspended.`);
  if (!ctx.flags.store && rows.length > 1) note(ctx, 'Set a default with `amboras stores use <id>`, or pass --store.');
}

async function storesCommand(ctx: Ctx, p: Parsed): Promise<number> {
  const [sub, id, extra] = p.positionals;
  const host = hostKey(ctx.flags.apiUrl);
  if (sub === 'use' || sub === 'unset') {
    if (sub === 'use' ? !id || extra : id) throw usage(`usage: amboras stores ${sub === 'use' ? 'use <store-id>' : 'unset'}`);
    if (sub === 'use' && !isStoreId(id!)) throw usage('a store id is a UUID such as 0b9e6c1e-2f4a-4d7b-9a3c-5e8f7a6b1c2d', ['`amboras stores` lists the stores of this connection.']);
    const { updateConfig } = await import('./storage.js');
    await updateConfig(ctx.io, (c) => {
      if (sub === 'use') (c.default_store ??= {})[host] = id!;
      else delete c.default_store?.[host];
    });
    if (ctx.flags.json) printJson(ctx, { store: sub === 'use' ? id : null });
    else if (sub === 'unset') ctx.io.out('Default store removed.\n');
    else {
      // Its name and state, when the API can be asked quickly; the default is saved either way.
      let chosen: StoreRow | undefined;
      try {
        chosen = storeRows(await callAction(ctx, STORES_ACTION, {}, undefined, Math.min(ctx.flags.timeoutMs, STORES_LOOKUP_TIMEOUT_MS)))?.find((r) => r.id.toLowerCase() === id!.toLowerCase());
      } catch (e) {
        if (!(e instanceof CliError)) throw e;
      }
      ctx.io.out(`Default store set to ${chosen?.name ? `${chosen.name} (${id})` : id}.\n`);
      if (chosen?.status === 'locked') note(ctx, 'This store is locked: reads work, changes will be refused.');
    }
    return EXIT.OK;
  }
  if (sub) throw usage(`unknown stores command "${sub}"`, ['See `amboras stores --help`.']);
  // The list of stores is a question about the connection, not about one store: no store_id.
  const data = await callAction(ctx, STORES_ACTION, {}, undefined);
  // Like an action's result: the table for a person (a terminal, or --output table), the API's JSON for a pipe.
  if (ctx.flags.output === 'json') printJson(ctx, data);
  else printStores(ctx, data);
  return EXIT.OK;
}

async function actionsCommand(ctx: Ctx, p: Parsed): Promise<number> {
  const [sub, extra] = p.positionals;
  if (sub === 'sync') {
    if (extra) throw usage(`unexpected argument "${extra}"`);
    const { list, changed } = await syncList(ctx, await readList(ctx));
    if (ctx.flags.json) printJson(ctx, { count: list.count, changed, etag: list.etag ?? null });
    else ctx.io.out(`${list.count} actions (${changed ? 'updated' : 'already up to date'}).\n`);
    return EXIT.OK;
  }
  if (sub) throw usage(`unknown actions command "${sub}"`, ['See `amboras actions --help`.']);
  const list = await listForRun(ctx);
  const tool = typeof p.values.tool === 'string' ? p.values.tool : undefined;
  const search = typeof p.values.search === 'string' ? p.values.search.toLowerCase() : undefined;
  const rows = list.actions.filter(
    (a) => (!tool || a.tool === tool) && (!search || a.name.toLowerCase().includes(search) || a.summary.toLowerCase().includes(search)),
  );
  if (ctx.flags.json) {
    printJson(ctx, rows);
    return EXIT.OK;
  }
  const pad = Math.max(0, ...rows.map((a) => a.name.length));
  for (const a of rows) ctx.io.out(`${a.name.padEnd(pad)}  ${clean(a.mode).padEnd(5)}  ${clean(a.summary)}${flag(a)}\n`);
  note(ctx, `${rows.length} of ${list.actions.length} actions. Run one with \`amboras ${rows[0] ? commandFor(rows[0].name) : '<area> <resource> <verb>'}\`.`);
  return EXIT.OK;
}

/** Hidden: `amboras __complete <words…>` prints completion candidates. Disk only, never fails. */
async function completeCommand(words: string[], io: IO): Promise<number> {
  try {
    const flags = { ...(await buildFlags(io, {}, { silent: true })), quiet: true }; // never a warning into the user's prompt
    const { complete } = await import('./completion.js');
    const list = await readListForHelp({ io, flags });
    const found = complete(list?.actions ?? [], words.length ? words : ['']);
    if (found.length) io.out(found.join('\n') + '\n');
  } catch {
    // completion must never print an error into the user's prompt
  }
  return EXIT.OK;
}
