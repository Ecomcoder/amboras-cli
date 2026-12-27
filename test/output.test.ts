import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chooseColumns, colorJson, pickFields, renderTable, toYaml } from '../src/context.js';
import { FakeApi } from './fake-server.js';
import { Sandbox } from './harness.js';

let api: FakeApi;
let box: Sandbox;
beforeEach(async () => {
  api = await new FakeApi().start();
  box = new Sandbox(api);
  box.env.AMBORAS_TOKEN = api.issue().access_token;
  await box.cli('actions', 'sync');
});
afterEach(async () => {
  await api.stop();
  box.cleanup();
});

const PRODUCTS = {
  products: [
    { id: 'prod_1', title: 'Blue mug', description: '<p>A mug.</p>', handle: 'blue-mug', status: 'published', thumbnail: null, variants_count: 2, created_at: '2026-01-02T03:04:05.000Z', options: [{ id: 'o1' }], tags: ['a', 'b'], variants: [{ sku: 'BM-1' }, { sku: 'BM-2' }], metadata: null, subtitle: '' },
    { id: 'prod_2', title: 'Red\x1b[31m mug', description: 'Plain\ntwo lines', handle: 'red-mug', status: 'draft', thumbnail: null, variants_count: 1, created_at: '2026-02-03T10:20:30+02:00', options: [], tags: [], variants: [], metadata: null, subtitle: '' },
  ],
  count: 57,
  offset: 0,
  limit: 2,
};
const answer = (data: unknown): void => {
  api.intercept = (q) => (q.method === 'POST' ? { status: 200, body: { data } } : undefined);
};

describe('column choice', () => {
  const rows = PRODUCTS.products;
  it('scalars only, nothing empty everywhere, no long text or markup, well-known fields first, then response order', () => {
    expect(chooseColumns(rows, 200)).toEqual(['id', 'title', 'handle', 'status', 'created_at', 'variants_count']);
    expect(chooseColumns([{ zeta: 1, total: 5, name: 'n', email: 'e@x', id: 'i', currency_code: 'usd', display_id: 7, updated_at: 'u', alpha: true }], 200)).toEqual(['id', 'name', 'email', 'display_id', 'total', 'currency_code', 'updated_at', 'zeta', 'alpha']);
    expect(chooseColumns([{ id: 1, note: 'x'.repeat(61) }, { id: 2, note: 'short' }], 200)).toEqual(['id']);
    expect(chooseColumns([{ id: 1, mixed: 'a' }, { id: 2, mixed: { deep: 1 } }], 200)).toEqual(['id']);
  });

  it('stops when the width is filled, and always keeps one column', () => {
    expect(chooseColumns(rows, 30)).toEqual(['id', 'title', 'handle']);
    expect(chooseColumns(rows, 14)).toEqual(['id']);
    expect(chooseColumns(rows, 1)).toEqual(['id']);
    expect(chooseColumns([], 80)).toEqual([]);
  });
});

describe('table rendering', () => {
  it('wide: aligned, upper-case headings, timestamps in UTC minutes, cells cleaned, and a paging footer', () => {
    const { text, notes } = renderTable(PRODUCTS, { width: 120 });
    expect(text).toBe(
      [
        'ID      TITLE     HANDLE    STATUS     CREATED AT        VARIANTS COUNT',
        'prod_1  Blue mug  blue-mug  published  2026-01-02 03:04  2',
        'prod_2  Red mug   red-mug   draft      2026-02-03 08:20  1',
        '',
      ].join('\n'),
    );
    expect(notes).toEqual(['2 of 57 shown. --limit and --offset page; --output json shows every field.']);
  });

  it('narrow: fewer columns, no row wider than the terminal, long cells end in an ellipsis', () => {
    const narrow = renderTable(PRODUCTS, { width: 30 }).text.split('\n');
    expect(narrow[0]).toBe('ID      TITLE     HANDLE');
    expect(Math.max(...narrow.map((l) => l.length))).toBeLessThanOrEqual(30);
    const long = renderTable([{ id: 'x'.repeat(50), name: 'n' }], { width: 100 }).text.split('\n');
    expect(long[1]).toBe('x'.repeat(39) + '…  n');
    const cut = renderTable([{ id: 'abcdefghijklmnopqrstuvwxyz' }], { width: 20 }).text.split('\n');
    expect(cut[1]).toBe('abcdefghijklmnopqrs…');
  });

  it('an empty list, a bare array, a single object, and anything else', () => {
    expect(renderTable({ orders: [], count: 0 })).toEqual({ text: '', notes: ['No orders found.'] });
    expect(renderTable([])).toEqual({ text: '', notes: ['No results found.'] });
    expect(renderTable([{ id: 1 }, { id: 2 }]).text).toBe('ID\n1\n2\n');
    expect(renderTable({ id: 'o1', total: 2999, paid: true, note: null, items: [1], customer: { id: 'c' }, at: '2026-01-02T03:04:05Z' })).toEqual({
      text: 'id     o1\ntotal  2999\npaid   true\nat     2026-01-02 03:04\n',
      notes: ['2 nested fields were left out; --output json shows them.'],
    });
    expect(renderTable({ order: { id: 'o1', lines: [] } })).toEqual({ text: 'id  o1\n', notes: ['1 nested field was left out; --output json shows it.'] });
    // two lists: not a table
    expect(renderTable({ a: [{ x: 1 }], b: [{ y: 2 }], n: 3 }).text).toBe('n  3\n');
    expect(renderTable('done\x1b[2J').text).toBe('done\n');
    expect(renderTable(42).text).toBe('42\n');
    expect(renderTable(undefined).text).toBe('null\n');
  });

  it('--fields picks the columns: dot paths, arrays joined, an unknown path is an empty cell', () => {
    const { text } = renderTable(PRODUCTS, { width: 120, fields: ['id', 'tags', 'variants', 'options.id', 'nope.deeper'] });
    expect(text.split('\n')[0]).toBe('ID      TAGS  VARIANTS                        OPTIONS.ID  NOPE.DEEPER');
    expect(text.split('\n')[1]).toBe('prod_1  a, b  {"sku":"BM-1"}, {"sku":"BM-2"}  o1');
    expect(text.split('\n')[2]).toBe('prod_2');
    expect(pickFields(PRODUCTS, ['id', 'nope', 'variants'])).toEqual({
      products: [{ id: 'prod_1', nope: null, variants: [{ sku: 'BM-1' }, { sku: 'BM-2' }] }, { id: 'prod_2', nope: null, variants: [] }],
      count: 57,
      offset: 0,
      limit: 2,
    });
    expect(pickFields([{ a: { b: 1 }, c: 2, v: [{ s: 'x' }, { s: 'y' }, {}] }], ['a.b', 'v.s'])).toEqual([{ 'a.b': 1, 'v.s': ['x', 'y'] }]);
    expect(pickFields({ id: 1, x: 2 }, ['id'])).toEqual({ id: 1 });
    expect(pickFields('text', ['id'])).toBe('text');
  });
});

describe('yaml', () => {
  it('writes block style, and quotes every string that would read as something else', () => {
    expect(toYaml({ name: 'Blue mug', count: 2, ok: true, none: null, price: 29.5 })).toBe('name: Blue mug\ncount: 2\nok: true\nnone: null\nprice: 29.5\n');
    const tricky = ['123', '1.5', '1e3', '-1', '0x1f', 'true', 'False', 'null', 'Null', '~', 'yes', 'No', 'on', 'off', 'y', 'n', '', ' lead', 'trail ', 'a: b', 'a #b', 'key:', '- item', '[x]', '{x}', '#c', '&a', '*a', '!t', '|', '>', "'q'", '"q"', '%d', '@h', '`c`', '2026-01-02', 'ünï', 'tab\there', 'nan', '.inf'];
    for (const s of tricky) expect(toYaml(s), JSON.stringify(s)).toBe(JSON.stringify(s).replace(/[\x7f-\x9f]/g, '') + '\n');
    expect(toYaml('esc\x1b[2J')).toBe('"esc\\x1b[2J"\n'); // YAML's own escape
    for (const s of ['plain', 'Blue mug', 'a_b-c.d', 'x/y (z)', 'user@example.com', 'v1.2+build']) expect(toYaml(s)).toBe(s + '\n');
    expect(toYaml({ 'odd key: x': 1, '5x': 2, true: 3, 7: 4 })).toBe('"7": 4\n"odd key: x": 1\n"5x": 2\n"true": 3\n');
  });

  it('nested values, empty collections and multi-line strings', () => {
    expect(toYaml({ a: [], b: {}, c: [1, 'two', null, [], {}], d: { e: { f: [{ g: 1, h: [2, 3] }, 'x'] } } })).toBe(
      ['a: []', 'b: {}', 'c:', '  - 1', '  - two', '  - null', '  - []', '  - {}', 'd:', '  e:', '    f:', '      - g: 1', '        h:', '          - 2', '          - 3', '      - x', ''].join('\n'),
    );
    expect(toYaml([[1, 2], [3]])).toBe('- - 1\n  - 2\n- - 3\n');
    expect(toYaml({ text: 'line one\nline two\n\nline four' })).toBe('text: |-\n  line one\n  line two\n\n  line four\n');
    expect(toYaml({ text: 'ends with newline\nyes\n' })).toBe('text: |\n  ends with newline\n  yes\n');
    expect(toYaml(['a\nb'])).toBe('- |-\n  a\n  b\n');
    // only quoting keeps these exact: leading space, trailing space, two trailing newlines, a control character
    for (const s of [' a\nb', 'a \nb', 'a\nb\n\n', '\nb']) expect(toYaml({ t: s })).toBe(`t: ${JSON.stringify(s)}\n`);
    expect(toYaml({ t: 'a\n\x07b' })).toBe('t: "a\\n\\x07b"\n');
    expect(toYaml(null)).toBe('null\n');
    expect(toYaml([])).toBe('[]\n');
    expect(toYaml({})).toBe('{}\n');
  });
});

describe('--output', () => {
  it('not a terminal and nothing asked for: JSON, byte for byte what it was', async () => {
    answer(PRODUCTS);
    const r = await box.cli('products', 'list');
    // DEL / C1 escaped, as the default output always was; ESC is escaped by JSON itself
    expect(r.stdout).toBe(JSON.stringify(PRODUCTS, null, 2) + '\n');
    expect(r.stderr).toBe('');
    const data = { c1: '\x9b31m', text: 'x' };
    answer(data);
    expect((await box.cli('products', 'list')).stdout).toBe('{\n  "c1": "\\u009b31m",\n  "text": "x"\n}\n');
    expect((await box.cli('products', 'list', '--json')).stdout).toBe(JSON.stringify(data, null, 2) + '\n');
    expect((await box.cli('products', 'list', '--output', 'json')).stdout).toBe(JSON.stringify(data, null, 2) + '\n');
    expect((await box.cli('run', 'products.products.list', '-o', 'json')).stdout).toBe(JSON.stringify(data, null, 2) + '\n');
  });

  it('a terminal and nothing asked for: a table, with the footer on stderr', async () => {
    answer(PRODUCTS);
    box.stdoutIsTTY = true;
    box.columns = 60;
    const r = await box.cli('products', 'list');
    expect(r.stdout).toBe('ID      TITLE     HANDLE    STATUS     CREATED AT\nprod_1  Blue mug  blue-mug  published  2026-01-02 03:04\nprod_2  Red mug   red-mug   draft      2026-02-03 08:20\n');
    expect(r.stderr).toBe('2 of 57 shown. --limit and --offset page; --output json shows every field.\n');
    expect((await box.cli('run', 'products.products.list')).stdout).toBe(r.stdout);
    expect((await box.cli('products', 'list', '--quiet')).stderr).toBe('');
    answer({ products: [], count: 0 });
    const none = await box.cli('products', 'list');
    expect(none.stdout).toBe('');
    expect(none.stderr).toBe('No products found.\n');
  });

  it('table and yaml can be asked for anywhere; AMBORAS_OUTPUT sets the default; flags win', async () => {
    answer({ id: 'o1', total: 5 });
    expect((await box.cli('orders', 'get', '-o', 'table')).stdout).toBe('id     o1\ntotal  5\n');
    expect((await box.cli('orders', 'get', '--output=yaml')).stdout).toBe('id: o1\ntotal: 5\n');
    box.env.AMBORAS_OUTPUT = 'yaml';
    expect((await box.cli('orders', 'get')).stdout).toBe('id: o1\ntotal: 5\n');
    expect((await box.cli('orders', 'get', '--json')).stdout).toBe(JSON.stringify({ id: 'o1', total: 5 }, null, 2) + '\n');
    expect((await box.cli('orders', 'get', '-o', 'TABLE')).stdout).toBe('id     o1\ntotal  5\n');
  });

  it('an invalid --output is a usage error (exit 2); an invalid AMBORAS_OUTPUT is a warning and the default', async () => {
    for (const args of [['orders', 'list', '--output', 'xml'], ['orders', 'list', '-o', ''], ['orders', 'list', '--json', '--output', 'yaml'], ['orders', 'list', '--fields', ' , ']]) {
      const r = await box.cli(...args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toMatch(/code: usage|"code":"usage"/);
    }
    expect(api.seen(/^\/v1\/actions\/./, 'POST')).toHaveLength(0);
    // help and the version are never stopped by it
    for (const args of [['--help', '--output', 'xml'], ['orders', '--help', '-o', 'xml'], ['help', 'login', '--output=xml'], ['--version', '--output', 'xml']]) {
      const r = await box.cli(...args);
      expect([r.code, r.stderr], args.join(' ')).toEqual([0, '']);
      expect(r.stdout.length, args.join(' ')).toBeGreaterThan(0);
    }

    box.env.AMBORAS_OUTPUT = 'csv\x1b[2J';
    answer({ id: 'o1' });
    const r = await box.cli('orders', 'get');
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('warning: AMBORAS_OUTPUT expects table, json or yaml, got "csv"; using the default\n');
    expect(JSON.parse(r.stdout)).toEqual({ id: 'o1' }); // the default for a pipe
    box.stdoutIsTTY = true;
    expect((await box.cli('orders', 'get', '--no-color')).stdout).toBe('id  o1\n'); // and for a terminal
    expect((await box.cli('orders', 'get', '--quiet')).stderr).toBe('');
    const help = await box.cli('--help');
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Usage:');
    expect((await box.cli('--version')).code).toBe(0);
    expect((await box.cli('orders', 'get', '-o', 'yaml')).stderr).toBe(''); // a flag decides: nothing to warn about
    const tab = await box.cli('__complete', 'ord');
    expect([tab.code, tab.stderr]).toEqual([0, '']);
  });

  it('--fields works for table, json and yaml, and is not sent as a parameter', async () => {
    answer(PRODUCTS);
    const table = await box.cli('products', 'list', '-o', 'table', '--fields', 'id, variants.sku,status');
    expect(table.stdout).toBe('ID      VARIANTS.SKU  STATUS\nprod_1  BM-1, BM-2    published\nprod_2                draft\n');
    const json = JSON.parse((await box.cli('products', 'list', '--json', '--fields', 'id,status')).stdout);
    expect(json).toEqual({ products: [{ id: 'prod_1', status: 'published' }, { id: 'prod_2', status: 'draft' }], count: 57, offset: 0, limit: 2 });
    expect((await box.cli('products', 'list', '-o', 'yaml', '--fields', 'id')).stdout).toBe('products:\n  - id: prod_1\n  - id: prod_2\ncount: 57\noffset: 0\nlimit: 2\n');
    for (const q of api.seen(/^\/v1\/actions\/./, 'POST')) expect(q.json.params).toEqual({});
  });

  it('JSON on a terminal is coloured unless colour is off; the data is the same', async () => {
    const data = { name: 'a "quoted" \\ value', n: -1.5e3, ok: true, none: null, list: [1, 'two'] };
    answer(data);
    box.stdoutIsTTY = true;
    const colour = await box.cli('orders', 'get', '--json');
    expect(colour.stdout).toContain('\x1b[34m"name"\x1b[0m: \x1b[32m"a \\"quoted\\" \\\\ value"\x1b[0m');
    expect(colour.stdout).toContain('\x1b[34m"n"\x1b[0m: \x1b[33m-1500\x1b[0m');
    expect(colour.stdout).toContain('\x1b[2mnull\x1b[0m');
    expect(JSON.parse(colour.stdout.replace(/\x1b\[\d+m/g, ''))).toEqual(data);
    for (const off of [['--no-color'], []]) {
      if (!off.length) box.env.NO_COLOR = '1';
      expect((await box.cli('orders', 'get', '--output', 'json', ...off)).stdout).toBe(JSON.stringify(data, null, 2) + '\n');
    }
    expect(colorJson('{"a": "b: c", "d": [true, false, null, 0]}')).toBe('{\x1b[34m"a"\x1b[0m: \x1b[32m"b: c"\x1b[0m, \x1b[34m"d"\x1b[0m: [\x1b[33mtrue\x1b[0m, \x1b[33mfalse\x1b[0m, \x1b[2mnull\x1b[0m, \x1b[33m0\x1b[0m]}');
  });

  it('errors are unaffected: stderr, the same exit code, the same JSON shape', async () => {
    api.intercept = (q) => (q.method === 'POST' ? { status: 422, body: { error: { code: 'bad', message: 'no' } } } : undefined);
    for (const o of ['table', 'yaml']) {
      const r = await box.cli('orders', 'list', '-o', o);
      expect([r.code, r.stdout, r.stderr]).toEqual([1, '', 'error: no\ncode: bad\n']);
    }
    for (const args of [['-o', 'json'], ['--output=json'], ['--json']]) {
      const r = await box.cli('orders', 'list', ...args);
      expect([r.code, r.stdout, r.stderr]).toEqual([1, '', '{"error":{"code":"bad","message":"no"}}\n']);
    }
    // an error in the flags themselves, with JSON asked for
    expect(JSON.parse((await box.cli('orders', 'list', '-o', 'json', '--timeout', 'x')).stderr).error.code).toBe('usage');
  });

  it('the built-in commands keep their own output and honour --output json like --json', async () => {
    box.stdoutIsTTY = true;
    box.env.NO_COLOR = '1';
    expect((await box.cli('whoami')).stdout).toContain('Signed in:');
    expect(JSON.parse((await box.cli('whoami', '-o', 'json')).stdout).signed_in).toBe(true);
    expect(Array.isArray(JSON.parse((await box.cli('actions', '--tool', 'orders_read', '--output', 'json')).stdout))).toBe(true);
    expect((await box.cli('actions', '--tool', 'orders_read', '-o', 'yaml')).stdout).toMatch(/^orders\.orders\.list +read/);
    expect(JSON.parse((await box.cli('describe', 'orders.orders.list', '-o', 'json')).stdout).does).toBeDefined();
  });
});
