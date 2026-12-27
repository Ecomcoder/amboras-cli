import type { Action } from './cache.js';
import { CORE_COMMANDS } from './help.js';
import { children, resolve } from './tree.js';

const GLOBAL = ['--json', '--store', '--api-url', '--yes', '--timeout', '--no-color', '--quiet', '--verbose', '--help', '--version'];
const PARAMS = ['--param', '--params', '--params-file'];
const CORE_FLAGS: Record<string, string[]> = {
  login: ['--scope', '--no-browser'],
  actions: ['--tool', '--search'],
  run: PARAMS,
};
const CORE_ARGS: Record<string, string[]> = {
  completion: ['bash', 'zsh', 'fish'],
  actions: ['sync'],
  stores: ['use', 'unset'],
};

/**
 * Candidates for the word being typed. `words` is everything after `amboras`; the last element is
 * the (possibly empty) partial word. Reads nothing but the action list it is given.
 */
export function complete(actions: Action[], words: string[]): string[] {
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
  return out.filter((c) => c.startsWith(partial));
}

/**
 * The script asks `amboras __complete` on every Tab (disk cache only, so it follows the cached list
 * without being regenerated). The words known when the script was generated are embedded as the
 * fallback for the first word, for when the binary cannot be run.
 */
export function completionScript(shell: string, actions: Action[]): string | undefined {
  const top = [...Object.keys(CORE_COMMANDS), ...children(actions, [])].join(' ');
  if (shell === 'bash') {
    return `# amboras bash completion. Load with:  source <(amboras completion bash)
_amboras_top="${top}"
_amboras() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" out
  if ! out="$(amboras __complete "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)"; then
    out=""
    [ "$COMP_CWORD" -eq 1 ] && out="$_amboras_top"
  fi
  COMPREPLY=($(compgen -W "$out" -- "$cur"))
}
complete -o default -F _amboras amboras
`;
  }
  if (shell === 'zsh') {
    return `#compdef amboras
# amboras zsh completion. Load with:  source <(amboras completion zsh)
_amboras_top=(${top})
_amboras() {
  local -a candidates
  local out
  if out="$(amboras __complete "\${(@)words[2,CURRENT]}" 2>/dev/null)"; then
    candidates=("\${(@f)out}")
  elif (( CURRENT == 2 )); then
    candidates=($_amboras_top)
  fi
  compadd -a candidates
}
compdef _amboras amboras
`;
  }
  if (shell === 'fish') {
    return `# amboras fish completion. Load with:  amboras completion fish | source
set -g __amboras_top ${top}
function __amboras_complete
  set -l words (commandline -opc) (commandline -ct)
  set -e words[1]
  amboras __complete $words 2>/dev/null
  or begin
    test (count $words) -le 1; and printf '%s\\n' $__amboras_top
  end
end
complete -c amboras -f -a '(__amboras_complete)'
`;
  }
  return undefined;
}
