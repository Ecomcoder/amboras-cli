# Amboras CLI

`amboras` runs anything your Amboras store connection can do, from a terminal or a script.

It is a thin client of the Amboras Action API. It holds no business rules: the server decides
permissions, validation, plans and money. The CLI finds out what exists by asking the API, so a new
action on the server is a new command here without a CLI release.

## Install

```sh
npm install -g @amboras-dev/cli     # Node 22 or newer
amboras --version
```

## Sign in

```sh
amboras login
```

Your browser opens the Amboras sign-in page. The CLI waits on a local port
(`http://127.0.0.1:<port>/callback`) for the answer, using OAuth 2.1 with PKCE, and stores the
sign-in in the OS keychain. When no keychain is available it uses
`~/.config/amboras/credentials.json`, readable only by you (mode 0600). `amboras whoami --verbose`
says which one is in use. The access token is renewed by itself; when that is no longer possible the
CLI says to run `amboras login` again.

| | |
|---|---|
| `amboras login --no-browser` | Print the sign-in URL instead of opening a browser |
| `amboras login --scope "a b"` | Ask for specific access scopes |
| `amboras whoami` | API host, signed in or not, token expiry, default store |
| `amboras logout` | Forget the sign-in and the cached action list |

A token is never printed, not even with `--verbose` (the `Authorization` header is masked).

## Use

```sh
amboras stores                               # the stores this connection serves
amboras stores use <store-id>                # save a default store (or pass --store / AMBORAS_STORE)

amboras orders list --limit 5                # short form of: amboras orders orders list
amboras orders orders get -p id=order_123
amboras checkout design get --json | jq .colors
amboras products products create -p title="Blue mug" -p price=2999 --yes

amboras actions --search refund              # find an action
amboras describe orders.orders.list          # its parameters
amboras run orders.orders.list -p limit=5    # run by full name
```

### Parameters

| Form | Meaning |
|---|---|
| `-p key=value`, `--param key=value` | One parameter. The value is read as JSON when it parses (`5`, `true`, `[1,2]`, `{"a":1}`), otherwise as text. Force text with JSON quotes: `-p 'zip="00123"'` |
| `--params '{"limit":5}'` | A JSON object |
| `--params-file p.json`, `--params-file -` | A JSON file, or stdin |
| `--limit 5`, `--status=draft`, `--featured` | After a store command, any flag the CLI does not own is a parameter (`--featured` alone is `true`) |

They are applied in command-line order, so a later one overrides an earlier one. The CLI's own global
flags (below) are never parameters; pass a parameter with one of those names through `-p`.
A value that starts with `-` needs the `=` form: `--offset=-1`.

### Global flags

| Flag | |
|---|---|
| `--json` | Machine output: exactly the JSON result on stdout, nothing else |
| `--store <id>` | The store to act in (env `AMBORAS_STORE`) |
| `--api-url <url>` | The API to call (env `AMBORAS_API_URL`, default `https://mcp.amboras.com`) |
| `-y`, `--yes` | Do not ask before a write action |
| `--timeout <secs>` | Give up on a request after this long (default 120) |
| `--no-color` | No colour (also `NO_COLOR`, and whenever stdout is not a terminal) |
| `-q`, `--quiet` | No progress or warning messages |
| `--verbose` | Log each request and its status to stderr |
| `-h`, `--help`, `-V`, `--version` | |

Without `--json`, results are printed as indented JSON for now (there is no table view in v0).
Data goes to stdout; messages, prompts and errors go to stderr.

### Write actions ask first

An action whose mode is `write` asks `Run <name> in <store>? [y/N]` on a terminal. Pass `--yes` to
skip the question. When stdin is not a terminal and `--yes` is absent, the CLI refuses (exit 2)
instead of guessing. Read actions never ask.

## CI

Skip `login`. Set `AMBORAS_TOKEN` to an access token; the CLI uses it as is and touches no keychain
or credentials file.

```sh
export AMBORAS_TOKEN=…            # from your secret store
export AMBORAS_STORE=<store-id>   # when the connection serves several stores
amboras orders list --limit 50 --json > orders.json
amboras products products update -p id=prod_1 -p status=published --yes --json
```

With `--json`, a failure leaves stdout empty and prints the API's `{"error":{"code","message",…}}`
on stderr. It is always the last line of stderr; add `--quiet` to make it the only line.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | The action failed: the API answered with an error (invalid input, not allowed, plan, not found, server error) |
| 2 | Usage: unknown command or flag, bad parameter, a store must be named (`store_required`), or a write action was not confirmed |
| 3 | Not signed in, or the sign-in expired or was rejected |
| 4 | Rate limited; the message says how many seconds to wait |
| 5 | Network: the API could not be reached, or the request timed out |

Errors look like this:

```
error: limit must be at most 100.
code: invalid_params
```

## How commands are discovered

There are two kinds of commands.

**Built in:** `login`, `logout`, `whoami`, `stores`, `actions`, `describe`, `run`, `completion`,
`help`.

**Discovered:** everything else. The API lists its actions (`GET /v1/actions`), named
`area.resource.verb`. Each one is a command: `amboras <area> <resource> <verb>` is the same as
`amboras run <area>.<resource>.<verb>`. When area and resource are the same word you may leave one
out: `amboras orders list`. A built-in command wins over an area of the same name; `run` reaches
every action.

```sh
amboras --help                        # built-in commands and the areas
amboras orders --help                 # an area's resources and verbs
amboras orders orders --help          # a resource's verbs, with summaries
amboras orders orders list --help     # one action's parameters
```

The list is cached on disk, per API host and store, with its `ETag`:
`$XDG_CACHE_HOME/amboras` or `~/.cache/amboras` (`%LOCALAPPDATA%\amboras\Cache` on Windows).

- Running a command checks the list with the API at most once an hour (`If-None-Match`, usually a
  bodyless `304`). `amboras actions sync` checks now.
- **Help and completion read only the disk cache** and never wait on the network. The one exception
  is an action's own parameter help (`<verb> --help`, `describe`): it is fetched the first time,
  then cached per action until the list's ETag changes. If that fetch fails, `--help` shows the
  cached summary instead.
- Offline, or the API fails while checking: the cached list is used and one warning line goes to
  stderr.
- No cache and no network: an error that says to run `amboras login` and `amboras actions sync`.
- An unknown command on a cache that was not just checked triggers one check, so a new server
  action works at once. A mistyped command gets a "Did you mean" and is never guessed. There are no
  prefix abbreviations.

**Build-time snapshot (hook, unused in v0).** If a `snapshot.json` sits at the package root (the
body of `GET /v1/actions`, optionally with `etag`), `loadSnapshot()` in `src/cache.ts` uses it
wherever no disk cache exists yet, so help works before the first sign-in. A release job can write
that file before `npm publish`; none ships today.

## Shell completion

```sh
source <(amboras completion bash)      # bash
source <(amboras completion zsh)       # zsh
amboras completion fish | source       # fish
```

Completion covers built-in commands, areas, resources, verbs (short form included), action names
after `run` / `describe`, and flag names. It asks `amboras __complete` on each Tab, which reads only
the disk cache. It does not complete parameter names or values, and a global flag's value typed
before the command (`amboras --store x ord<Tab>`) confuses it.

## Startup time

Target: under 150 ms. Measured with `npm run bench` (40 cold starts each, a 1,300-action / 244 KB
cache on disk) on Node 24.9, Linux x64, 4 vCPU:

| Command | Median | p90 |
|---|---|---|
| `node -e 0` (the floor) | 20 ms | 25 ms |
| `amboras --version` | 36 ms | 40 ms |
| `amboras --help` | 38 ms | 46 ms |
| `amboras orders --help` | 45 ms | 55 ms |
| `amboras orders orders --help` | 43 ms | 49 ms |
| `amboras __complete orders ""` (one Tab) | 39 ms | 43 ms |

How: no CLI framework. `node:util` `parseArgs` plus a small router (`src/main.ts`), because commands
are discovered at runtime (oclif documents that runtime commands lose its manifest startup cache).
The network, OAuth and keychain code is loaded only by the commands that need it. Run the benchmark
on your own machine before quoting these numbers for it.

## Dependencies

Runtime: none required. `@napi-rs/keyring` is an optional dependency for the OS keychain; when it
cannot load, the credentials file is used. Set `AMBORAS_NO_KEYRING=1` to force the file. The browser
is opened with the system opener (`open`, `xdg-open`, `rundll32`).

## Environment

| Variable | |
|---|---|
| `AMBORAS_TOKEN` | Access token for CI; no storage is touched |
| `AMBORAS_STORE` | Default store id |
| `AMBORAS_API_URL` | API base URL |
| `AMBORAS_NO_KEYRING` | Keep the sign-in in the credentials file, not the OS keychain |
| `NO_COLOR` | No colour |
| `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` | Where config and cache live |

## Develop

```sh
npm install
npm run typecheck
npm run build          # tsc → dist/
npm test               # vitest, 2 workers, against an in-process fake API + OAuth server
npm run bench
```

`test/binary.test.ts` runs the built `dist/cli.js` as a real process and is skipped when `dist/`
does not exist, so build before testing.

## License

MIT
