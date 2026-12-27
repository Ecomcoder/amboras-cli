import type { Action, ActionList } from './cache.js';
import { clean, terminalJson } from './io.js';
import { children, commandFor } from './tree.js';

/**
 * A lookup table with no prototype. These tables are indexed with words the user typed (and
 * `x in table` is asked of them), so `constructor` or `__proto__` must find nothing, not
 * something inherited from Object.prototype.
 */
export const table = <T>(entries: Record<string, T>): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, entries);

export const CORE_COMMANDS: Record<string, string> = table({
  login: 'Sign in through the browser',
  logout: 'Sign out and forget the stored sign-in',
  whoami: 'Show the API host, sign-in state and default store',
  stores: 'List the stores this connection serves',
  actions: 'List or search the actions the API offers',
  describe: "Show one action's help",
  run: 'Run an action by its full name',
  completion: 'Print a shell completion script (bash, zsh, fish)',
  help: 'Show help for a command',
});

const GLOBAL_FLAGS = `Global flags:
  -o, --output <f>   table, json or yaml (default: table on a terminal, json otherwise;
                     env AMBORAS_OUTPUT)
  --json             The same as --output json: only the JSON result on stdout
  --fields <a,b.c>   Only these fields of each row (dot paths)
  --store <id>       The store to act in (env AMBORAS_STORE)
  --api-url <url>    The API to call (env AMBORAS_API_URL)
  -y, --yes          Do not ask before running a write action
  --timeout <secs>   Give up on a request after this long (default 120)
  --no-color         No colour (also NO_COLOR, or when not a terminal)
  -q, --quiet        No progress or warning messages
  --verbose          Log requests to stderr (tokens are masked)
  -h, --help         Help for any command
  -V, --version      Print the version`;

const PARAM_FLAGS = `Parameters (later ones override earlier ones):
  -p, --param key=value   One parameter; the value is read as JSON when it parses, else as text
  --params '<json>'       A JSON object of parameters
  --params-file <path>    A JSON file of parameters ("-" reads stdin)
  --<name> <value>        Shorthand for --param <name>=<value>, except names the CLI
                          uses itself (listed in \`amboras --help\`)`;

/**
 * The CLI's own flags: after a store command, \`--<one of these>\` is never an action's parameter.
 * (The option tables in main.ts are the source; a test keeps this list in step with them.)
 */
export const OWN_FLAGS: readonly string[] = ['json', 'output', 'fields', 'store', 'api-url', 'yes', 'no-color', 'quiet', 'verbose', 'timeout', 'help', 'version', 'param', 'params', 'params-file'];
/** What the CLI's flag of that name does, for the line that tells it apart from the API's parameter. */
const OWN_FLAG_DOES = table<string>({ fields: 'picks output columns' });

export const CORE_HELP: Record<string, string> = table({
  login: `Usage: amboras login [--scope "<scope ...>"] [--no-browser]

Sign in through the browser. The CLI opens the sign-in page, waits on a local
port for the answer, and stores the sign-in in the OS keychain (or, when no
keychain is available, in a file only you can read).

Flags:
  --scope "<a b>"   Ask for these access scopes (space-separated)
  --no-browser      Print the sign-in URL instead of opening a browser

In CI, skip login and set AMBORAS_TOKEN to an access token.`,
  logout: `Usage: amboras logout

Sign out of this API host: revoke the tokens at the sign-in server when it
offers that, then remove the stored sign-in, the client registration, the
default store and the cached action list. Exits 1, still signed in, when the
stored sign-in cannot be removed.`,
  whoami: `Usage: amboras whoami [--verbose] [--json]

Show the API host, whether you are signed in, when the access token expires and
the default store. The token itself is never shown. --verbose also says where
the sign-in is stored. Exits 3 when not signed in.`,
  stores: `Usage: amboras stores [--json]
       amboras stores use <store-id>
       amboras stores unset

List the stores this connection serves (runs store.connected_stores.list).
"use" saves a default store for this API host; --store and AMBORAS_STORE
override it. "unset" removes it.`,
  actions: `Usage: amboras actions [--tool <tool>] [--search <text>] [--json]
       amboras actions sync

List the actions the API offers for this connection and store. "sync" asks the
API for the current list now (otherwise it is checked at most once an hour).

Flags:
  --tool <tool>     Only actions of this tool
  --search <text>   Only actions whose name or summary contains the text`,
  describe: `Usage: amboras describe <area.resource.verb> [--json]

Show an action's help: what it does and the parameters it takes.`,
  run: `Usage: amboras run <area.resource.verb> [parameters] [--yes] [--json]

Run an action. The same as: amboras <area> <resource> <verb> [parameters]
A write action asks before it runs; pass --yes to skip the question.

${PARAM_FLAGS}`,
  completion: `Usage: amboras completion <bash|zsh|fish>

Print a completion script. It completes commands, areas, resources and verbs
from the cached action list, without calling the API.

  bash:  source <(amboras completion bash)
  zsh:   source <(amboras completion zsh)
  fish:  amboras completion fish | source`,
  help: `Usage: amboras help [command ...]

Show help for a command. The same as: amboras <command> --help`,
});

function columns(words: string[], indent = '  ', width = 78): string {
  const lines: string[] = [];
  let line = indent;
  for (const w of words) {
    if (line.length > indent.length && line.length + w.length + 2 > width) {
      lines.push(line.trimEnd());
      line = indent;
    }
    line += w + '  ';
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines.join('\n');
}

export function topHelp(list: ActionList | undefined, version: string): string {
  const pad = Math.max(...Object.keys(CORE_COMMANDS).map((c) => c.length));
  const core = Object.entries(CORE_COMMANDS).map(([c, d]) => `  ${c.padEnd(pad)}  ${d}`).join('\n');
  const areas = list ? children(list.actions, []) : [];
  const discovered = areas.length
    ? `Store commands (${list!.actions.length} actions${list!.snapshot ? ', bundled list' : ''}):
${columns(areas)}

  amboras <area> --help lists what an area can do.`
    : `Store commands:
  None cached yet. Run \`amboras login\`, then \`amboras actions sync\`.`;
  return `amboras ${version} - command-line client for the Amboras Action API

Usage:
  amboras <command> [flags]
  amboras <area> <resource> <verb> [parameters]

Commands:
${core}

${discovered}

${GLOBAL_FLAGS}

Examples:
  amboras login
  amboras orders list --limit 5
  amboras products products create -p title="Blue mug" --yes
  amboras describe orders.orders.list
`;
}

/** Marks an action the connection cannot use. Server text: one line, no control characters. */
export const flag = (a: Action): string => (a.available ? '' : `  (unavailable${a.reason ? `: ${clean(a.reason)}` : ''})`);

export interface HelpView {
  /** Also list the actions the API does not offer to this connection. */
  all?: boolean;
  /** Terminal width; lines are wrapped (grids) or cut (summaries) to it. */
  width?: number;
}

const WRITE_MARK = '*';
const UNAVAILABLE_MARK = '!';
const isWrite = (a: Action): boolean => a.mode !== 'read'; // the same rule as the confirmation

const cut = (line: string, width: number): string => (line.length > width ? line.slice(0, Math.max(1, width - 1)) + '…' : line);

/**
 * Help for `amboras <area>` or `amboras <area> <resource>`: what is below it. Reads only the list
 * it is given. Actions the API does not offer are counted, and listed only with `all`.
 */
export function groupHelp(actions: Action[], prefix: string[], view: HelpView = {}): string {
  const width = Math.max(40, view.width ?? 80);
  const byName = new Map(actions.map((a) => [a.name, a]));
  const under = (p: string[]): Action[] => actions.filter((a) => a.name.startsWith(p.join('.') + '.'));
  const shown = view.all ? actions : actions.filter((a) => a.available);
  const hidden = under(prefix).length - shown.filter((a) => a.name.startsWith(prefix.join('.') + '.')).length;
  const kids = children(shown, prefix);
  const cmd = `amboras ${prefix.join(' ')}`;
  const lines: string[] = [];
  const leaves = kids.filter((k) => byName.has([...prefix, k].join('.'))).map((k) => [k, byName.get([...prefix, k].join('.'))!] as const);
  const groups = kids.filter((k) => children(shown, [...prefix, k]).length > 0);
  let writes = false;
  let unavailable = false;
  if (leaves.length) {
    const pad = Math.max(...leaves.map(([k]) => k.length));
    lines.push(`Usage: ${cmd} <verb> [parameters]`, '', 'Verbs:');
    // One line per verb, the ones that can be run first.
    for (const [k, a] of [...leaves.filter(([, a]) => a.available), ...leaves.filter(([, a]) => !a.available)]) {
      const state = a.available ? '' : `not available${a.reason ? ` (${clean(a.reason)})` : ''}: `;
      lines.push(cut(`  ${k.padEnd(pad)}  ${isWrite(a) ? '[write]' : '[read] '}  ${state}${clean(a.summary)}`, width));
    }
  }
  if (groups.length) {
    if (leaves.length) lines.push('');
    else lines.push(`Usage: ${cmd} <resource> <verb> [parameters]`, '');
    lines.push('Resources:');
    for (const g of groups) {
      const short = prefix.length === 1 && g === prefix[0];
      lines.push(`  ${g}${short ? `   (short form: ${cmd} <verb>)` : ''}`);
      const verbs = children(shown, [...prefix, g]).map((v) => {
        const a = byName.get([...prefix, g, v].join('.'));
        if (a && isWrite(a)) writes = true;
        if (a && !a.available) unavailable = true;
        return v + (a && isWrite(a) ? WRITE_MARK : '') + (a && !a.available ? UNAVAILABLE_MARK : '');
      });
      lines.push(columns(verbs, '    ', width));
    }
  }
  const notes: string[] = [];
  if (writes) notes.push(`${WRITE_MARK} changes the store`);
  if (unavailable) notes.push(`${UNAVAILABLE_MARK} not available through the API yet`);
  if (hidden > 0) notes.push(`${hidden} more ${hidden === 1 ? 'is' : 'are'} not available through the API yet; \`--all\` lists them.`);
  if (!kids.length) lines.push(`Usage: ${cmd} <verb> [parameters]`);
  if (notes.length) lines.push('', ...notes);
  lines.push('', `${cmd} ${groups.length ? '<resource> ' : ''}<verb> --help shows an action's parameters.`);
  return lines.join('\n') + '\n';
}

/** Headings the CLI words itself, whatever the key is called in the API's answer. */
const HEADINGS = table<string>({ not_available_to_ai_apps: 'Not available through the API yet' });

const title = (key: string): string => HEADINGS[key] ?? key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ');

/**
 * `"title*:string"` → `title  string  (required)`. Anything else is printed as it came. A parameter
 * named like one of the CLI's own flags is shown the way it has to be passed, and noted in `clashes`.
 */
function paramLine(spec: unknown, clashes: string[]): string {
  if (typeof spec !== 'string') return `  ${terminalJson(spec, undefined, true)}`;
  const m = /^([^:*]+)(\*)?:(.+)$/.exec(clean(spec));
  if (!m) return `  ${clean(spec)}`;
  const own = OWN_FLAGS.includes(m[1]!);
  if (own && !clashes.includes(m[1]!)) clashes.push(m[1]!);
  return `  ${own ? `-p ${m[1]}=<value>` : m[1]}  ${m[3]}${m[2] ? '  (required)' : ''}`;
}

/**
 * Help for one action. `data` is whatever `GET /v1/actions/{name}` returned: every key in it is
 * printed, known or not; nothing is assumed to be there.
 */
export function actionHelp(action: Action | { name: string }, data: unknown): string {
  const a = action as Partial<Action> & { name: string };
  const cmd = commandFor(a.name);
  const long = a.name.split('.').join(' ');
  const lines = [`${a.name}${a.mode ? `  [${clean(a.mode)}]` : ''}`];
  if (a.summary) lines.push(clean(a.summary));
  if (a.available === false) lines.push(`Not available through the API yet${a.reason ? `: ${clean(a.reason)}` : ''}`);
  lines.push('', `Usage: amboras ${cmd} [parameters]`);
  if (cmd !== long) lines.push(`       amboras ${long} [parameters]`);
  lines.push(`       amboras run ${a.name} [parameters]`);
  const clashes: string[] = [];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const [rawKey, value] of Object.entries(data as Record<string, unknown>)) {
      const key = clean(rawKey);
      lines.push('');
      if (typeof value === 'string') lines.push(`${title(key)}:`, ...clean(value, { multiline: true }).split('\n').map((l) => `  ${l}`));
      else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        lines.push(`${title(key)}:`, ...value.map((v) => (key === 'query' || key === 'body' ? paramLine(v, clashes) : `  ${clean(v)}`)));
      } else lines.push(`${title(key)}:`, ...terminalJson(value, 2, true).split('\n').map((l) => `  ${l}`));
    }
  } else if (data !== undefined && data !== null) {
    lines.push('', terminalJson(data, 2, true));
  }
  if (clashes.length) lines.push('', ...clashes.map((n) => `\`--${n}\` ${OWN_FLAG_DOES[n] ?? "is the CLI's own flag"}; pass the API's own \`${n}\` with \`-p ${n}=…\`.`));
  lines.push('', PARAM_FLAGS);
  return lines.join('\n') + '\n';
}
