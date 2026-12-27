import { describe, expect, it } from 'vitest';
import { chooseColumns, renderTable, toYaml } from '../src/context.js';
import { actionHelp, OWN_FLAGS } from '../src/help.js';
import { terminalJson } from '../src/io.js';
import { GLOBAL_OPTIONS, PARAM_OPTIONS } from '../src/main.js';

// ── YAML: what is written reads back as the same value, and shows nothing invisible ──────────────────

/**
 * A small reader for what `toYaml` writes for a flat map of strings (plain, double-quoted and
 * literal-block scalars). It is strict where a real YAML parser is: a line ends at LF, CR, NEL, LS
 * or PS; a control or format character may not appear raw; `\u` may not carry half of a surrogate
 * pair. Output that would only read back by luck fails here.
 */
function readYamlMap(text: string): Record<string, string> {
  const raw = /[^\t\n\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]/u.exec(text);
  if (raw) throw new Error(`raw U+${raw[0].codePointAt(0)!.toString(16)} in the output`);
  const unquote = (body: string): string =>
    body.replace(/\\(x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8}|.)/g, (m, e: string) => {
      if (e === 'n') return '\n';
      if (e === 't') return '\t';
      if (e === '"' || e === '\\') return e;
      if (!/^[xuU]./.test(e)) throw new Error(`unknown escape ${m}`);
      const code = parseInt(e.slice(1), 16);
      if (code >= 0xd800 && code <= 0xdfff) throw new Error(`surrogate escape ${m}`);
      return String.fromCodePoint(code);
    });
  /** A double-quoted scalar at the start of `s`: its value and what follows it. */
  const quoted = (s: string): [string, string] => {
    const m = /^"((?:\\.|[^"\\])*)"/.exec(s);
    if (!m) throw new Error(`unterminated quote in ${s}`);
    return [unquote(m[1]!), s.slice(m[0].length)];
  };
  const lines = text.replace(/\n$/, '').split(/\r\n|[\n\r\u0085\u2028\u2029]/);
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let key: string;
    let rest: string;
    if (line.startsWith('"')) [key, rest] = quoted(line);
    else [key, rest] = [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':'))];
    if (!rest.startsWith(': ')) throw new Error(`no value on line ${JSON.stringify(line)}`);
    rest = rest.slice(2);
    if (rest === '|' || rest === '|-') {
      const body: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1] === '' || lines[i + 1]!.startsWith('  '))) body.push(lines[++i]!.slice(2));
      out[key] = body.join('\n') + (rest === '|' ? '\n' : '');
    } else if (rest.startsWith('"')) {
      const [value, after] = quoted(rest);
      if (after) throw new Error(`text after the closing quote: ${after}`);
      out[key] = value;
    } else out[key] = rest;
  }
  return out;
}

describe('yaml: invisible characters and line separators', () => {
  const CASES = [
    'a\u202eb\u200b\u2028c\nd',
    'a\u2028b\nc',
    'a\u2029b\nc',
    'nel\u0085here\nz',
    '\ufeffbom\nline',
    'tag\u{e0041}\nline',
    'bidi \u2066x\u2069 \u061c\u200e\u200f\nline',
    'del\x7f c1\x9b c0\x07\nline',
    'cr\r\nline',
    'tab\tinside\nblock',
    'trailing tab\t\nline',
    'trailing space \nline',
    'emoji 😀\nline',
    'q"uo\\te\nline two\n',
    'plain block\nünï 日本 ✓',
    '\u{e0041}',
    'one line \u200b zero width',
    'a: b # c',
  ];

  it('every case reads back as the same string, as a value and as a key', () => {
    for (const s of CASES) {
      expect(readYamlMap(toYaml({ k: s })), JSON.stringify(s)).toEqual({ k: s });
      expect(readYamlMap(toYaml({ [s]: 'v' })), `key ${JSON.stringify(s)}`).toEqual({ [s]: 'v' });
    }
  });

  it('a literal block is only for visible text; anything else is double-quoted with YAML escapes', () => {
    expect(toYaml({ k: 'a\u202eb\u200b\u2028c\nd' })).toBe('k: "a\\u202eb\\u200b\\u2028c\\nd"\n');
    expect(toYaml({ k: 'a\u2028b\nc' })).toBe('k: "a\\u2028b\\nc"\n');
    expect(toYaml({ k: 'nel\u0085\nz', d: 'del\x7f\nz' })).toBe('k: "nel\\x85\\nz"\nd: "del\\x7f\\nz"\n');
    expect(toYaml({ k: 'q"\\\ttab \n' })).toBe('k: "q\\"\\\\\\ttab \\n"\n');
    expect(toYaml({ k: 'tab\tinside\nblock' })).toBe('k: |-\n  tab\tinside\n  block\n');
    expect(toYaml({ k: 'plain block\nünï 日本 ✓' })).toBe('k: |-\n  plain block\n  ünï 日本 ✓\n');
    expect(toYaml({ 'ke\u200by': 1 })).toBe('"ke\\u200by": 1\n');
  });

  it('a character above U+FFFF is one \\U escape in YAML, never a surrogate pair', () => {
    expect(toYaml('\u{e0041}')).toBe('"\\U000e0041"\n');
    expect(toYaml({ k: 'tag\u{e0001}\nline' })).toBe('k: "tag\\U000e0001\\nline"\n');
    expect(toYaml({ 'k\u{e007f}': 'emoji 😀\nline' })).toBe('"k\\U000e007f": "emoji 😀\\nline"\n');
    for (const s of CASES) expect(toYaml({ k: s, [s]: 1 }), JSON.stringify(s)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
  });
});

describe('text for a person', () => {
  it('a character above U+FFFF is one code point escape; a JSON document keeps the surrogate pair', () => {
    expect(terminalJson('a\u{e0041}b\u200b', undefined, true)).toBe('"a\\u{e0041}b\\u200b"');
    expect(terminalJson('a\u{e0041}b')).toBe('"a\\udb40\\udc41b"');
    expect(JSON.parse(terminalJson('a\u{e0041}b'))).toBe('a\u{e0041}b');
    const help = actionHelp({ name: 'orders.orders.list' }, { example: { note: 'x\u{e0041}y' } });
    expect(help).toContain('"note": "x\\u{e0041}y"');
    expect(renderTable(['x\u{e0041}y']).text).toBe('[\n  "x\\u{e0041}y"\n]\n');
  });
});

// ── tables ───────────────────────────────────────────────────────────────────────────────────────────

describe('a table of rows with no short scalar column', () => {
  it('shows up to 4 scalar columns anyway, cells cut to fit; never blank lines', () => {
    const long = (c: string): string => c.repeat(90);
    const rows = [
      { body: `<p>${long('a')}</p>`, note: long('b'), id: long('c'), text: 'two\nlines', extra: long('e'), nested: { x: 1 } },
      { body: '<b>short</b>', note: long('f'), id: long('g'), text: long('h'), extra: long('i'), nested: { x: 2 } },
    ];
    expect(chooseColumns(rows, 60)).toEqual([]);
    const { text, notes } = renderTable({ things: rows }, { width: 60 });
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('ID             BODY           NOTE           TEXT');
    expect(lines[1]).toBe(`${'c'.repeat(12)}…  <p>${'a'.repeat(9)}…  ${'b'.repeat(12)}…  two lines`);
    for (const l of lines) {
      expect(l.trim()).not.toBe('');
      expect(l.length).toBeLessThanOrEqual(60);
    }
    expect(notes).toEqual([]);
  });

  it('rows with no scalar field at all: one line saying so, and how to see them', () => {
    const data = { line_items: [{ a: { x: 1 }, b: [1] }, { a: { x: 2 }, c: null, d: '' }] };
    expect(renderTable(data)).toEqual({ text: '', notes: ['2 line items returned; no simple columns to show. Use --output json, or --fields <path,...>.'] });
    expect(renderTable([{ a: {} }]).notes).toEqual(['1 results returned; no simple columns to show. Use --output json, or --fields <path,...>.']);
    expect(renderTable(data, { fields: ['a.x'] }).text).toBe('A.X\n1\n2\n'); // --fields still decides
  });
});

describe('a very long list', () => {
  const rows = Array.from({ length: 200_000 }, (_, i) => ({ id: i, name: `n${i}` }));

  it('column widths are measured without spreading the rows onto the stack', () => {
    expect(chooseColumns(rows, 100)).toEqual(['id', 'name']);
  });

  it('a table stops at 10,000 rows and a footer says how many were left out', () => {
    const { text, notes } = renderTable({ rows, count: 200_000 }, { width: 100 });
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(10_001); // the heading and 10,000 rows
    expect(lines.at(-1)).toBe('9999  n9999');
    expect(notes).toEqual([
      '10000 of 200000 shown. --limit and --offset page; --output json shows every field.',
      '190000 more rows were not shown (a table stops at 10000). Use --output json to get them all.',
    ]);
    expect(renderTable(rows.slice(0, 10_000)).notes).toEqual([]);
  });
});

// ── help ─────────────────────────────────────────────────────────────────────────────────────────────

describe("help for an action whose parameter is named like one of the CLI's flags", () => {
  it('shows it as -p name=<value> and says which is which', () => {
    const help = actionHelp({ name: 'products.products.list', mode: 'read' }, { query: ['limit:number', 'fields:string', 'store*:string'], body: ['fields:string'] });
    expect(help).toContain('\n  limit  number\n  -p fields=<value>  string\n  -p store=<value>  string  (required)\n');
    expect(help).toContain("\n`--fields` picks output columns; pass the API's own `fields` with `-p fields=…`.\n");
    expect(help).toContain("\n`--store` is the CLI's own flag; pass the API's own `store` with `-p store=…`.\n");
    expect(help.match(/`--fields` picks/g)).toHaveLength(1);
    expect(help).toMatch(/Shorthand for --param <name>=<value>, except names the CLI\n +uses itself \(listed in `amboras --help`\)/);
  });

  it('says nothing extra when no name collides', () => {
    const help = actionHelp({ name: 'orders.orders.list' }, { query: ['limit:number', 'field:string'] });
    expect(help).toContain('\n  limit  number\n  field  string\n');
    expect(help).not.toContain('-p limit');
    expect(help).not.toContain("the API's own");
  });

  it("the list of the CLI's own flags is the one the parser uses", () => {
    expect([...OWN_FLAGS].sort()).toEqual(Object.keys({ ...GLOBAL_OPTIONS, ...PARAM_OPTIONS }).sort());
  });
});

// ── CI ───────────────────────────────────────────────────────────────────────────────────────────────

describe('workflows', () => {
  it('run on a pinned runner image, not a moving label', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['ci.yml', 'release.yml']) {
      const text = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');
      const runners = [...text.matchAll(/runs-on: (.+)/g)].map((m) => m[1]);
      expect(runners.length, file).toBeGreaterThan(0);
      for (const r of runners) expect(r, file).toBe('ubuntu-24.04');
    }
  });
});
