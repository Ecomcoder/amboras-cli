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
(`http://127.0.0.1:<port>/callback`, a fresh port for every sign-in) for the answer, using OAuth 2.1
with PKCE, and stores the sign-in in the OS keychain. When no keychain is available it uses a
`credentials.json` file readable only by you (mode 0600) in the config directory:

| | Config directory |
|---|---|
| Linux, macOS | `$XDG_CONFIG_HOME/amboras`, else `~/.config/amboras` (so `~/.config/amboras/credentials.json`) |
| Windows | `%APPDATA%\amboras` (so `%APPDATA%\amboras\credentials.json`), unless `XDG_CONFIG_HOME` is set |

`amboras whoami --verbose` says which one is in use. The access token is renewed by itself; when that
is no longer possible the CLI says to run `amboras login` again.

| | |
|---|---|
| `amboras login --no-browser` | Print the sign-in URL instead of opening a browser |
| `amboras login --scope "a b"` | Ask for specific access scopes |
| `amboras whoami` | API host, signed in or not, token expiry, default store |
| `amboras logout` | Sign out: revoke the tokens when the sign-in server offers that, then remove the stored sign-in, the client registration, the default store and the cached action list of this API. Exits 1, still signed in, if the stored sign-in cannot be removed |

The CLI does not print a token: `--verbose` masks the `Authorization` header and logs no request or
response body, a network error shows a fixed text and the system error code (never the runtime's own
message, which can quote a header), and a token that is not printable ASCII without spaces is
refused where it is read, with an error that does not repeat it.

## Use

```sh
amboras stores                               # the stores this connection serves, as a table (* = default)
amboras stores use <store-id>                # save a default store (a UUID; or pass --store / AMBORAS_STORE)

amboras orders list --limit 5                # short form of: amboras orders orders list
amboras orders orders get -p id=order_123
amboras checkout design get --json | jq .colors
amboras products products create -p title="Blue mug" -p price=2999 --yes

amboras actions --search refund              # find an action
amboras describe orders.orders.list          # its parameters
amboras run orders.orders.list -p limit=5    # run by full name
```

`amboras stores` prints one line per store, and `stores use` says which store it chose:

```text
$ amboras stores
  NAME        STORE ID                              ROLE   ACCESS  STATUS
* Blue Mugs   0b9e6c1e-2f4a-4d7b-9a3c-5e8f7a6b1c2d  owner  full    active
  Old shop    7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f  staff  read    locked
1 store is locked (read-only): over the plan's store limit, or suspended.
$ amboras stores use 7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f
Default store set to Old shop (7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f).
This store is locked: reads work, changes will be refused.
```

Like an action's result, `stores` is that table on a terminal and the API's answer as JSON when
piped or with `--output json` / `--json`; `--output table` forces the table.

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

### Output

An action's result is printed as a **table on a terminal** and as **JSON when stdout is not a
terminal**, so a pipe or a script gets pure JSON without asking. `--output` (`-o`) chooses; `--json`
is `--output json`.

```text
$ amboras products list --limit 2
ID      TITLE     HANDLE    STATUS     CREATED AT
prod_1  Blue mug  blue-mug  published  2026-01-02 03:04
prod_2  Red mug   red-mug   draft      2026-02-03 08:20
2 of 57 shown. --limit and --offset page; --output json shows every field.

$ amboras products list --limit 2 --output json | jq '.products[].id'
"prod_1"
"prod_2"

$ amboras products list --limit 1 --output yaml --fields id,title,variants.sku
products:
  - id: prod_1
    title: Blue mug
    variants.sku:
      - BM-1
      - BM-2
count: 57
offset: 0
limit: 1
```

- **table** is generic, with no per-action code. A list (the result itself, or its one list
  property) becomes rows; a single object becomes a list of its fields; anything else is printed as
  it is. Columns are the short scalar fields, the well-known ones first (`id`, `name`/`title`,
  `handle`, `status`, …), for as many as fit the terminal; a row never wraps, a long cell ends in
  `…`, and a timestamp is shown as `YYYY-MM-DD HH:MM` (UTC). The line after the table goes to
  stderr.
- **json** is the API's value. On a terminal it is coloured unless `--no-color` / `NO_COLOR`.
- **yaml** is the same value as YAML.
- `--fields id,title,variants.sku` picks the columns: dot paths into each row, a step through an
  array taken in each element, an unknown path left empty. With `json` and `yaml` each row keeps
  only those fields, and the envelope keeps its paging fields.

`--output` and `--fields` are the CLI's own flags: to send an action a parameter with one of those
names, use `-p fields=…` (the action's help shows it that way). `describe`, `actions` and `whoami`
keep their own output and honour `--output json` as they honour `--json`; `stores` follows the same
rule as an action. An invalid `AMBORAS_OUTPUT` is a one-line warning and the default is used; an
invalid `--output` is a usage error. Errors are not affected.

### Global flags

| Flag | |
|---|---|
| `-o`, `--output table\|json\|yaml` | How an action's result is printed (env `AMBORAS_OUTPUT`; see Output) |
| `--json` | The same as `--output json`. Machine output: exactly the JSON result on stdout, nothing else (see below for which commands) |
| `--fields a,b.c` | Only these fields of each row (dot paths; see Output) |
| `--store <id>` | The store to act in (env `AMBORAS_STORE`) |
| `--api-url <url>` | The API to call (env `AMBORAS_API_URL`, default `https://mcp.amboras.com`) |
| `-y`, `--yes` | Do not ask before a write action |
| `--timeout <secs>` | Give up on a request after this long (default 120) |
| `--no-color` | No colour (also `NO_COLOR`, and whenever stdout is not a terminal) |
| `-q`, `--quiet` | No progress or warning messages |
| `--verbose` | Log each request and its status to stderr |
| `-h`, `--help`, `-V`, `--version` | |

Without `--json`, results follow `--output`: a table on a terminal, JSON when piped (see Output).
Data goes to stdout; messages, prompts and errors go to stderr.

`--json` is honoured by: every store command and `run` (the action's `data`), `stores`,
`stores use` / `stores unset`, `actions`, `actions sync`, `describe`, help for an area, a resource
or an action (`amboras orders --help --json`), `login`, `logout`, `whoami`, and every error (the
`{"error":…}` document on stderr). It does not apply to text that has no JSON form: `amboras --help`,
the help of a built-in command (`amboras login --help`), `completion` and `--version` print the same
text with or without it.

### Write actions ask first

An action whose mode is anything but exactly `read` asks `Run <name> in <store>? [y/N]` on a
terminal. Pass `--yes` to skip the question. When stdin is not a terminal and `--yes` is absent, the
CLI refuses (exit 2) instead of guessing. `--yes=false` (or `0`, `no`) is "do ask". Read actions do
not ask, with one exception: when the action list could not be refreshed and the cached copy was
last checked 7 days ago or more, every action asks (or needs `--yes`), because the list is no longer
trusted to say "read". Before that, a failed refresh is one warning line on stderr and reads run.
The mode comes from the cached action list and no extra request is made to re-check it before
running: the server enforces permissions, the question is a convenience.

## CI

Skip `login`. Set `AMBORAS_TOKEN` to an access token; every command that calls the API uses it as is
and reads no keychain or credentials file. The exceptions are `login` and `logout`: they still write
and clear the stored sign-in (keychain or file) while `AMBORAS_TOKEN` is set, and say on stderr that
the variable keeps taking precedence. CI has no reason to run either.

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
amboras orders --help                 # an area's resources and verbs; * marks a verb that changes the store
amboras orders --help --all           # also what the API does not offer yet, marked !
amboras orders orders --help          # a resource's verbs: [read] or [write], and a summary
amboras orders orders list --help     # one action's parameters
```

The list is cached on disk, per API origin (scheme, host and port) and store, with its `ETag`:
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

**Bundled action list.** Each release ships `snapshot.json`, the action list at release time, so
`--help` and tab completion work straight after install, before the first sign-in (help says
"bundled list" while it is in use). It is never used to run an action: the first sign-in fetches the
server's list, which replaces it. A release reads it from the server's public action list
(`node scripts/snapshot.mjs --public https://mcp.amboras.com`, no sign-in), checks every entry, runs
the tests on it and ships that file; if the server cannot be read, the copy committed here ships
instead. So the published `snapshot.json` can be newer than the one in this repository.

**New-version notice.** On a terminal, at most once a day, the CLI starts a separate background
process that asks the public npm registry for the newest version; the command itself never waits for
it. When a newer version is known, two lines are printed on stderr after a command that succeeded, at
most once a day. Nothing about you or the command is sent. No check is started and nothing is printed
when stderr is not a terminal, in CI, with `--json` or `--quiet`, for `completion`, or when
`AMBORAS_NO_UPDATE_NOTIFIER=1` (or `NO_UPDATE_NOTIFIER=1`) is set.

## Shell completion

```sh
source <(amboras completion bash)      # bash
source <(amboras completion zsh)       # zsh
amboras completion fish | source       # fish
```

Completion covers built-in commands, areas, resources, verbs (short form included), action names
after `run` / `describe`, and flag names. The script is static and holds no action name: it asks
`amboras __complete` on each Tab, which reads only the disk cache, and takes the answer as plain
lines (nothing in it is ever evaluated by the shell). It does not complete parameter names or values, and a global flag's value typed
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
| `AMBORAS_TOKEN` | Access token for CI; used instead of the stored sign-in (`login` / `logout` still manage the stored one) |
| `AMBORAS_STORE` | Default store id (a UUID) |
| `AMBORAS_OUTPUT` | Default output format: `table`, `json` or `yaml` |
| `AMBORAS_API_URL` | API base URL: `https`, or `http` to `localhost` / `127.0.0.1` / `[::1]` only |
| `AMBORAS_NO_KEYRING` | Keep the sign-in in the credentials file, not the OS keychain |
| `NO_COLOR` | No colour |
| `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` | Where config and cache live |

## Security

- **https only.** The API base must be `https`; plain `http` is accepted only for `localhost`,
  `127.0.0.1` and `[::1]`. The same rule holds for every OAuth endpoint and for the URL handed to
  the browser. Redirects are not followed.
- **Sign-in endpoints are validated against the API origin.** The protected-resource metadata is
  read from the API origin; the sign-in server is the API itself or one that metadata lists; its
  metadata must name the issuer it was fetched for (RFC 8414 §3.3); the authorization, token and
  registration endpoints must be on that issuer's origin. Before every refresh the metadata is read
  and validated again, and the stored sign-in must name the same issuer and token endpoint, or
  nothing is sent. The local callback accepts only `GET /callback` with this sign-in's `state`; an
  `iss` in the answer must be that issuer, and is required when the server says it sends one
  (RFC 9207). The browser is then redirected to a static page, so the code does not stay in its
  address bar.
- **Tokens** live in the OS keychain, or in `credentials.json` with mode 0600 inside a 0700 config
  directory. Only one of the two is ever read for an API origin. Credentials, the client
  registration and the cache are kept per API origin (scheme + host + port), and a sign-in is used
  only for the API it was made for. The CLI does not print a token (see Sign in). `logout` revokes
  the tokens when the sign-in server advertises a revocation endpoint on its own origin (best effort;
  a failure is reported in one line), then removes both copies, the client registration, the default
  store and the cache. If a copy cannot be removed it says where it still is and exits 1 without
  saying "Signed out".
- **A long-stale action list is not trusted.** When the list could not be refreshed and the cached
  copy was last checked 7 days ago or more, every action asks before it runs (or needs `--yes`),
  whatever mode the cache gives it. Until then a failed refresh is a one-line warning: the server
  enforces permissions on every call, the question is a courtesy.
- **Flags mean what they say.** A boolean flag given a value accepts only `true`, `false`, `1`,
  `0`, `yes`, `no` and honours it; anything else is a usage error.
- **Server text is sanitised.** Action names must be `area.resource.verb` in `[a-z0-9_]`; anything
  else in the action list is dropped (one warning with the count). Summaries, error messages, store
  names and every other server-provided string (the URLs and headers `--verbose` logs included) have
  control characters, escape sequences, bidi controls and invisible characters removed before they
  reach the terminal. A scope the server asks for is repeated in a copyable command only when it is
  plainly a list of scope names. `--json` output of an action's `data` is the server's value,
  byte-exact (JSON escapes control characters).
- **Completion never evaluates server text.** The completion scripts are static; candidates are read
  as data lines from `amboras __complete`.
- **Reporting a vulnerability.** Please do not open a public issue. Use GitHub's private
  vulnerability reporting on this repository (the **Security** tab → **Report a vulnerability**).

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

## Releasing

A merge to `main` is a release. When a merge changes what ships (the source, the bundled action
list, the package files or this README), the Release workflow runs the tests, takes the next patch
version after the last `v*.*.*` tag, tags the commit, and sends the package to npm with provenance
through trusted publishing; there is no npm token. To start a new minor or major line, set `version`
in `package.json` above the last tag in the same pull request. `package.json` is not written back:
the tag is the record of what was released. The version is installable as soon as the workflow ends.
