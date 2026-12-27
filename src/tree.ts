import type { Action } from './cache.js';

export type Resolved =
  | { kind: 'action'; action: Action; short: boolean }
  | { kind: 'group'; prefix: string[]; actions: Action[] }
  | { kind: 'none' };

/**
 * Maps command words to an action. `orders orders list` is `orders.orders.list`; when area and
 * resource are the same word the resource may be left out (`orders list`). Exact names win over the
 * short form, and a full action wins over a group.
 */
export function resolve(actions: Action[], words: string[]): Resolved {
  if (words.length === 0) return { kind: 'none' };
  const name = words.join('.');
  const exact = actions.find((a) => a.name === name);
  if (exact) return { kind: 'action', action: exact, short: false };
  if (words.length >= 2) {
    const shortName = [words[0], ...words].join('.');
    const short = actions.find((a) => a.name === shortName);
    if (short) return { kind: 'action', action: short, short: true };
  }
  const prefix = name + '.';
  const under = actions.filter((a) => a.name.startsWith(prefix));
  if (under.length) return { kind: 'group', prefix: words, actions: under };
  return { kind: 'none' };
}

/** The distinct next words below `prefix`, in list order. */
export function children(actions: Action[], prefix: string[]): string[] {
  const p = prefix.length ? prefix.join('.') + '.' : '';
  const seen = new Set<string>();
  for (const a of actions) {
    if (!a.name.startsWith(p)) continue;
    const seg = a.name.slice(p.length).split('.')[0];
    if (seg) seen.add(seg);
  }
  return [...seen];
}

/** The command line for an action, in its shortest accepted form. */
export function commandFor(name: string): string {
  const parts = name.split('.');
  if (parts.length === 3 && parts[0] === parts[1]) parts.splice(1, 1);
  return parts.join(' ');
}

export function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
    }
  }
  return prev[b.length]!;
}

/** "Did you mean": close candidates only, closest first. Never used to run something by itself. */
export function suggest(word: string, candidates: Iterable<string>, max = 3): string[] {
  const limit = Math.max(2, Math.floor(word.length / 3));
  const scored: [number, string][] = [];
  for (const c of candidates) {
    const d = c.startsWith(word) && word.length >= 3 ? 1 : levenshtein(word, c);
    if (d <= limit && c !== word) scored.push([d, c]);
  }
  // only the closest: "lst" should offer "list", not every three-letter verb
  const best = Math.min(...scored.map((x) => x[0]));
  return scored
    .filter((x) => x[0] === best)
    .sort((x, y) => x[1].localeCompare(y[1]))
    .slice(0, max)
    .map((x) => x[1]);
}
