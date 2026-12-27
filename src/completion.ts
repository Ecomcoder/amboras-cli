import type { Action } from './cache.js';
import { CORE_COMMANDS, table } from './help.js';
import { children, resolve } from './tree.js';

const GLOBAL = ['--json', '--output', '--fields', '--store', '--api-url', '--yes', '--timeout', '--no-color', '--quiet', '--verbose', '--help', '--version'];
const PARAMS = ['--param', '--params', '--params-file', '--all'];
const CORE_FLAGS = table<string[]>({
  login: ['--scope', '--no-browser'],
  actions: ['--tool', '--search'],
  run: PARAMS,
});
const CORE_ARGS = table<string[]>({
  completion: ['bash', 'zsh', 'fish'],
  actions: ['sync'],
  stores: ['use', 'unset'],
});

/**
 * Candidates for the word being typed. `words` is everything after `amboras`; the last element is
 * the (possibly empty) partial word. Reads nothing but the action list it is given.
 */
export function complete(all: Action[], words: string[]): string[] {
  const actions = all.filter((a) => a.available); // what cannot be run is not offered
  const partial = words.at(-1) ?? '';
  const before = words.slice(0, -1).filter((w) => !w.startsWith('-'));
  const first = before[0] === 'help' ? before[1] : before[0];
  const rest = before[0] === 'help' ? before.slice(2) : before.slice(1);
  let out: string[];
  if (partial.startsWith('-')) {
    const dynamic = first !== undefined && !(first in CORE_COMMANDS);
    out = [...(first ? (CORE_FLAGS[first] ?? (dynamic ? PARAMS : [])) : []), ...GLOBAL];
  } else if (first === undefined) {
    out = [...Object.keys(CORE_COMMANDS), ...children(actions, [])];
  } else if (first === 'run' || first === 'describe') {
    out = rest.length === 0 ? actions.map((a) => a.name) : [];
  } else if (first in CORE_COMMANDS) {
    out = rest.length === 0 ? (CORE_ARGS[first] ?? []) : [];
  } else {
    const path = [first, ...rest];
    if (resolve(actions, path).kind === 'action') out = [];
    else {
      out = children(actions, path);
      // short form: `orders <verb>` when the resource is also called `orders`
      if (path.length === 1) out = [...new Set([...out, ...children(actions, [first, first])])];
    }
  }
  // The sink: a candidate is a word made of [A-Za-z0-9_.-] or it is not printed. The action list is
  // validated where it is read; this holds even if that validation were ever loosened.
  return out.filter((c) => c.startsWith(partial) && CANDIDATE.test(c));
}

const CANDIDATE = /^[A-Za-z0-9_.-]+$/;

/**
 * The scripts are STATIC: they contain no action name and no other server text. On every Tab they
 * run `amboras __complete <words…>` (disk cache only) and take its output as data, one candidate
 * per line. No shell ever evaluates a candidate:
 *  - bash: `read -r` into a variable, a quoted prefix test, an array append. No `compgen -W`
 *    (which expands `$(…)` in its word list) and no unquoted expansion.
 *  - zsh: `${(f)"$(…)"}` splits the quoted output on newlines only; `compadd -a` takes the array.
 *  - fish: a command substitution's output is split into lines and used as arguments; fish never
 *    re-parses expanded text, and `$words` expands to the same arguments it was set from.
 */
export function completionScript(shell: string): string | undefined {
  if (shell === 'bash') {
    return `# amboras bash completion. Load with:  source <(amboras completion bash)
_amboras() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" line
  COMPREPLY=()
  while IFS= read -r line; do
    [[ -n "$line" && "$line" == "$cur"* ]] && COMPREPLY+=("$line")
  done < <(amboras __complete "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
}
complete -o default -F _amboras amboras
`;
  }
  if (shell === 'zsh') {
    return `#compdef amboras
# amboras zsh completion. Load with:  source <(amboras completion zsh)
_amboras() {
  local -a candidates
  candidates=(\${(f)"$(amboras __complete "\${(@)words[2,CURRENT]}" 2>/dev/null)"})
  compadd -a candidates
}
compdef _amboras amboras
`;
  }
  if (shell === 'fish') {
    return `# amboras fish completion. Load with:  amboras completion fish | source
function __amboras_complete
  set -l words (commandline -opc) (commandline -ct)
  set -e words[1]
  amboras __complete $words 2>/dev/null
end
complete -c amboras -f -a '(__amboras_complete)'
`;
  }
  return undefined;
}
