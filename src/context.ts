import { clean, terminalJson, type IO } from './io.js';

export interface GlobalFlags {
  /** Machine output was asked for: `--json`, `--output json` or `AMBORAS_OUTPUT=json`. */
  json: boolean;
  /** How an action's result is printed. Not asked for: a table on a terminal, JSON otherwise. */
  output: 'table' | 'json' | 'yaml';
  /** `--fields`: the columns (dot paths into each row) to show. */
  fields?: string[];
  store?: string;
  /** Where the store id came from, for `whoami`. */
  storeSource?: 'flag' | 'env' | 'config';
  apiUrl: string;
  yes: boolean;
  color: boolean;
  quiet: boolean;
  verbose: boolean;
  timeoutMs: number;
  /** True when --timeout was passed (login then uses it for the browser wait as well). */
  timeoutExplicit: boolean;
}

export interface Ctx {
  io: IO;
  flags: GlobalFlags;
  /** Set once this process has asked the API for the action list, so it never asks (or warns) twice. */
  syncAttempted?: boolean;
  /**
   * Set when the action list in use could not be refreshed and was last checked 7 days ago or more
   * (or is the bundled one): what it says about an action's mode is then not taken on trust.
   */
  listUnverified?: boolean;
  /** Kinds of warning already printed by this process (see `warnOnce`). */
  warned?: Set<string>;
}

/**
 * A message for the human on stderr (warnings, progress). Silenced by --quiet. With --json these
 * still print, before the error document: the `{error}` JSON is always the LAST line of stderr, and
 * `--json --quiet` leaves it as the only one. Errors do not go through here.
 */
export function note(ctx: Ctx, text: string): void {
  // Notes often quote the server (an error message inside a warning): one line, no control characters.
  if (!ctx.flags.quiet) ctx.io.err(clean(text) + '\n');
}

/** A warning that is printed at most once per run, however many files or retries trigger it. */
export function warnOnce(ctx: Ctx, kind: string, text: string): void {
  if ((ctx.warned ??= new Set()).has(kind)) return;
  ctx.warned.add(kind);
  note(ctx, text);
}

/**
 * The result on stdout. With --json it is JSON.stringify's bytes, untouched (it escapes C0, so a
 * consumer gets exactly the server's value). Without it a person is reading a terminal: DEL and C1,
 * which JSON.stringify leaves raw, are written as \\u escapes. JSON asked for on a terminal with
 * colour on is that terminal form, coloured.
 */
export function printJson(ctx: Ctx, data: unknown): void {
  const value = data === undefined ? null : data;
  const text = !ctx.flags.json ? terminalJson(value, 2) : ctx.flags.color ? colorJson(terminalJson(value, 2)) : JSON.stringify(value, null, 2);
  ctx.io.out(text + '\n');
}

/** Help text on stdout; section headings in bold when colour is on (a terminal, no NO_COLOR, no --no-color). */
export function printHelp(ctx: Ctx, input: string): void {
  const text = clean(input, { multiline: true }); // the builders clean each server field; this is the backstop
  ctx.io.out(ctx.flags.color ? text.replace(/^(Usage:|[A-Z][A-Za-z ]*(?: \(.*\))?:)/gm, '\x1b[1m$1\x1b[0m') : text);
}

// ── action results: table, JSON or YAML ─────────────────────────────────────────────────────────────

export type OutputFormat = 'table' | 'json' | 'yaml';
export const OUTPUT_FORMATS: readonly OutputFormat[] = ['table', 'json', 'yaml'];

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === '';

/** Columns shown first, in this order, when the rows have them. */
const PREFERRED = ['id', 'name', 'title', 'handle', 'status', 'email', 'display_id', 'total', 'currency_code', 'created_at', 'updated_at'];
const MAX_TEXT = 60;
const MAX_CELL = 40;
const GAP = 2;
/** A table stops here; the rest is counted in a footer line. */
export const MAX_TABLE_ROWS = 10_000;
const MAX_FALLBACK_COLUMNS = 4;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const MARKUP = /[\r\n]|<[a-z!/][^>]*>/i;

/** A cell's text: an ISO timestamp as `YYYY-MM-DD HH:MM` (UTC), arrays joined, everything through `clean()`. */
function cell(v: unknown): string {
  if (isEmpty(v)) return '';
  if (typeof v === 'string' && ISO_TIME.test(v)) {
    const t = new Date(v);
    if (!Number.isNaN(t.getTime())) return t.toISOString().slice(0, 16).replace('T', ' ');
  }
  if (Array.isArray(v)) return v.map((x) => (isScalar(x) ? clean(x) : isEmpty(x) ? '' : clean(JSON.stringify(x)))).join(', ');
  return clean(isScalar(v) ? v : JSON.stringify(v));
}

const fit = (text: string, width: number): string => (text.length > width ? text.slice(0, Math.max(1, width - 1)) + '…' : text);
const heading = (name: string): string => clean(name).toUpperCase().replace(/_/g, ' ');

/**
 * The value at a dot path (`a.b.c`) in a row; undefined when any step is missing. A step through
 * an array is taken in each of its elements (`variants.sku` is every variant's sku).
 */
export function atPath(row: unknown, path: string): unknown {
  const step = (v: unknown, keys: string[]): unknown => {
    if (!keys.length) return v;
    if (Array.isArray(v)) return v.flatMap((x) => step(x, keys) ?? []);
    if (!isRow(v) || !Object.hasOwn(v, keys[0]!)) return undefined;
    return step(v[keys[0]!], keys.slice(1));
  };
  return step(row, path.split('.'));
}

/**
 * Which columns a table of `rows` shows at `width`. Only fields that are scalar in every row where
 * they are set; not the ones empty everywhere; not long text, markup or multi-line text. The
 * well-known ones come first, then the rest in the response's own order, for as long as they fit.
 */
export function chooseColumns(rows: Row[], width: number): string[] {
  const names: string[] = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!names.includes(k)) names.push(k);
  const usable = names.filter((k) => {
    const values = rows.map((r) => r[k]).filter((v) => !isEmpty(v));
    return values.length > 0 && values.every((v) => isScalar(v) && !(typeof v === 'string' && (v.length > MAX_TEXT || MARKUP.test(v))));
  });
  const ordered = [...PREFERRED.filter((k) => usable.includes(k)), ...usable.filter((k) => !PREFERRED.includes(k))];
  const out: string[] = [];
  let used = 0;
  for (const k of ordered) {
    const w = columnWidth(rows, k);
    if (out.length && used + GAP + w > width) break;
    used += (out.length ? GAP : 0) + w;
    out.push(k);
  }
  return out;
}

/** A loop, not `Math.max(...rows)`: a spread of a very long list overflows the stack. */
function columnWidth(rows: Row[], path: string, max = MAX_CELL): number {
  let w = heading(path).length;
  for (const r of rows) w = Math.max(w, cell(atPath(r, path)).length);
  return Math.min(max, w);
}

/** When no column qualifies: the first few fields that hold a scalar in any row, long or not. */
function fallbackColumns(rows: Row[]): string[] {
  const names: string[] = [];
  for (const r of rows) for (const [k, v] of Object.entries(r)) if (isScalar(v) && v !== '' && !names.includes(k)) names.push(k);
  return [...PREFERRED.filter((k) => names.includes(k)), ...names.filter((k) => !PREFERRED.includes(k))].slice(0, MAX_FALLBACK_COLUMNS);
}

function tableLines(rows: Row[], columns: string[], width: number, max = MAX_CELL): string[] {
  const widths = columns.map((c) => columnWidth(rows, c, max));
  const line = (cells: string[]): string => fit(cells.map((c, i) => fit(c, widths[i]!).padEnd(widths[i]!)).join(' '.repeat(GAP)).trimEnd(), width); // a row never wraps
  return [line(columns.map(heading)), ...rows.map((r) => line(columns.map((c) => cell(atPath(r, c)))))];
}

/** The one list in a result: the result itself, or its only array-of-objects property. */
function findList(data: unknown): { rows: Row[]; name?: string } | undefined {
  if (Array.isArray(data)) return data.every(isRow) ? { rows: data } : undefined;
  if (!isRow(data)) return undefined;
  const lists = Object.entries(data).filter(([, v]) => Array.isArray(v) && v.every(isRow));
  return lists.length === 1 ? { rows: lists[0]![1] as Row[], name: lists[0]![0] } : undefined;
}

export interface Rendered {
  /** For stdout. */
  text: string;
  /** For the person, on stderr: what was left out and how to see it. */
  notes: string[];
}

/**
 * A result as a table, with no knowledge of any action: a list becomes rows, a single object a
 * list of its fields, anything else is printed as it is.
 */
export function renderTable(data: unknown, opts: { width?: number; fields?: string[] } = {}): Rendered {
  const width = Math.max(20, opts.width ?? 100);
  const list = findList(data);
  if (list) {
    const what = list.name ? clean(list.name).replace(/_/g, ' ') : 'results';
    if (!list.rows.length) return { text: '', notes: [`No ${what} found.`] };
    const rows = list.rows.length > MAX_TABLE_ROWS ? list.rows.slice(0, MAX_TABLE_ROWS) : list.rows;
    let columns = opts.fields ?? chooseColumns(rows, width);
    let max = MAX_CELL;
    if (!columns.length) {
      // No short scalar column: show a few scalar ones anyway, cut to share the width.
      columns = fallbackColumns(rows);
      if (!columns.length) return { text: '', notes: [`${list.rows.length} ${what} returned; no simple columns to show. Use --output json, or --fields <path,...>.`] };
      max = Math.max(1, Math.min(MAX_CELL, Math.floor((width - GAP * (columns.length - 1)) / columns.length)));
    }
    const count = isRow(data) && typeof data.count === 'number' ? data.count : undefined;
    const notes = count === undefined ? [] : [`${rows.length} of ${count} shown. --limit and --offset page; --output json shows every field.`];
    if (rows.length < list.rows.length) notes.push(`${list.rows.length - rows.length} more rows were not shown (a table stops at ${MAX_TABLE_ROWS}). Use --output json to get them all.`);
    return { text: tableLines(rows, columns, width, max).join('\n') + '\n', notes };
  }
  if (isRow(data)) {
    // `{ product: { … } }`: the one object inside is the result.
    const only = Object.values(data);
    const subject = only.length === 1 && isRow(only[0]) ? only[0] : data;
    const keys = opts.fields ?? Object.keys(subject).filter((k) => isScalar(subject[k]) && subject[k] !== '');
    const nested = opts.fields ? 0 : Object.values(subject).filter((v) => typeof v === 'object' && v !== null).length;
    const pad = Math.max(0, ...keys.map((k) => clean(k).length));
    return {
      text: keys.map((k) => fit(`${clean(k).padEnd(pad)}  ${cell(atPath(subject, k))}`.trimEnd(), width) + '\n').join(''),
      notes: nested ? [`${nested} nested ${nested === 1 ? 'field was' : 'fields were'} left out; --output json shows ${nested === 1 ? 'it' : 'them'}.`] : [],
    };
  }
  return { text: (typeof data === 'string' ? clean(data, { multiline: true }) : terminalJson(data ?? null, 2, true)) + '\n', notes: [] };
}

/**
 * `--fields` for JSON and YAML: each row keeps only the picked paths (the path is the key). The
 * envelope around a list keeps its other scalar fields (count, offset, limit).
 */
export function pickFields(data: unknown, fields: string[]): unknown {
  const pick = (row: Row): Row => Object.fromEntries(fields.map((f) => [f, atPath(row, f) ?? null]));
  const list = findList(data);
  if (list) {
    const rows = list.rows.map(pick);
    if (list.name === undefined) return rows;
    const envelope: Row = {};
    for (const [k, v] of Object.entries(data as Row)) {
      if (k === list.name) envelope[k] = rows;
      else if (isScalar(v) || v === null) envelope[k] = v;
    }
    return envelope;
  }
  return isRow(data) ? pick(data) : data;
}

const YAML_PLAIN = /^[A-Za-z_][A-Za-z0-9_ ./()@+-]*$/;
const YAML_WORD = /^(null|true|false|yes|no|on|off|y|n|nan|inf)$/i;

// What YAML output carries as it is: letters, marks, numbers, punctuation, symbols and spaces.
// Everything else is escaped: controls (NEL too), format characters (bidi, zero-width, BOM, tags),
// the line and paragraph separators (a YAML parser may end the line there), lone surrogates and
// unassigned code points.
const YAML_TEXT = String.raw`\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}`;
const YAML_PRINTABLE = new RegExp(`^[${YAML_TEXT}]$`, 'u');
/** Not for a literal block: anything but a tab, a line feed or printable text of the BMP. */
const YAML_NOT_BLOCK = new RegExp(`[^\\t\\n${YAML_TEXT}]|[\\u{10000}-\\u{10ffff}]`, 'u');

/**
 * A double-quoted YAML scalar, with YAML's own escapes: \\xXX, \\uXXXX and, above U+FFFF, \\UXXXXXXXX
 * (YAML has no surrogate-pair escape; JSON's would read back as two broken characters).
 */
function yamlQuoted(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    const hex = (digits: number): string => code.toString(16).padStart(digits, '0');
    if (ch === '"' || ch === '\\') out += '\\' + ch;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (YAML_PRINTABLE.test(ch)) out += ch;
    else out += code <= 0xff ? '\\x' + hex(2) : code <= 0xffff ? '\\u' + hex(4) : '\\U' + hex(8);
  }
  return out + '"';
}

/** A string (a value or a key) as a YAML scalar: plain only when it cannot be read as anything else, else double-quoted. */
function yamlString(s: string): string {
  const plain = YAML_PLAIN.test(s) && !YAML_WORD.test(s) && !s.endsWith(' ') && !s.includes(': ') && !s.includes(' #') && !s.endsWith(':');
  return plain ? s : yamlQuoted(s);
}

/** The lines of a multi-line string as a literal block, or undefined when only quoting keeps it exact and visible. */
function yamlBlock(s: string, pad: string): string[] | undefined {
  if (!s.includes('\n') || YAML_NOT_BLOCK.test(s) || /^[ \t\n]/.test(s) || /[ \t](\n|$)/.test(s) || s.endsWith('\n\n')) return undefined;
  const keep = s.endsWith('\n');
  const body = (keep ? s.slice(0, -1) : s).split('\n');
  return [keep ? '|' : '|-', ...body.map((l) => (l ? pad + l : ''))];
}

function yamlLines(value: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent);
  const inline = (v: unknown): string[] | undefined => {
    if (v === null || v === undefined) return ['null'];
    if (typeof v === 'string') return yamlBlock(v, pad + '  ') ?? [yamlString(v)];
    if (typeof v === 'number') return [Number.isFinite(v) ? String(v) : 'null'];
    if (typeof v === 'boolean') return [String(v)];
    if (Array.isArray(v)) return v.length ? undefined : ['[]'];
    return Object.keys(v as object).length ? undefined : ['{}'];
  };
  const top = inline(value);
  if (top) return [pad + top[0]!, ...top.slice(1)];
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const one = inline(item);
      if (one) return [`${pad}- ${one[0]}`, ...one.slice(1)];
      const child = yamlLines(item, indent + 2);
      return [`${pad}- ${child[0]!.trimStart()}`, ...child.slice(1)];
    });
  }
  return Object.entries(value as Row).flatMap(([k, v]) => {
    const one = inline(v);
    return one ? [`${pad}${yamlString(k)}: ${one[0]}`, ...one.slice(1)] : [`${pad}${yamlString(k)}:`, ...yamlLines(v, indent + 2)];
  });
}

/** A JSON value as YAML (block style). Small and dependency-free: it only has to write what JSON can hold. */
export function toYaml(value: unknown): string {
  return yamlLines(value, 0).join('\n') + '\n';
}

const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** Colours for JSON on a terminal: keys, strings, numbers and booleans, null. */
export function colorJson(json: string): string {
  return json.replace(JSON_TOKEN, (m, str?: string, colon?: string) => {
    if (str !== undefined) return colon !== undefined ? `\x1b[34m${str}\x1b[0m${colon}` : `\x1b[32m${str}\x1b[0m`;
    return m === 'null' ? `\x1b[2m${m}\x1b[0m` : `\x1b[33m${m}\x1b[0m`;
  });
}

/** An action's result on stdout, in the chosen format. */
export function printResult(ctx: Ctx, data: unknown): void {
  const { output, fields } = ctx.flags;
  if (output === 'table') {
    const { text, notes } = renderTable(data, { width: ctx.io.columns, fields });
    if (text) ctx.io.out(text);
    for (const n of notes) note(ctx, n);
    return;
  }
  const value = fields ? pickFields(data, fields) : data;
  if (output === 'yaml') ctx.io.out(toYaml(value === undefined ? null : value));
  else printJson(ctx, value);
}
