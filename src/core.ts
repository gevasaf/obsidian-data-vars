/*
 * Data Vars core: everything that doesn't need Obsidian. Shared by the plugin and the
 * command-line checker, so both read notes exactly the same way.
 */
import { runFormula, evaluate, parseFormula, errorMessage, hasOwn, isObject, type Scope, type FormulaFn } from "./formula.ts";

export { runFormula, hasOwn, isObject, type Scope };

export const VAR_RE = /\{\{([^{}\n]+?)\}\}/g;
export const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
export const PATH_RE = /^[A-Za-z_$][\w$]*(\.([A-Za-z_$][\w$]*|\d+))*$/;

/** Parsed JSON: anything JSON.parse can return. */
export type Json = unknown;

// ---- small helpers ------------------------------------------------------------

export const isPlain = (v: unknown): boolean => v === null || typeof v !== "object";

export const round = (x: number, digits = 2): number => Math.round(x * 10 ** digits) / 10 ** digits;
export const pct = (x: number, digits = 1): string => round(x * 100, digits) + "%";

type Picker = (o: unknown) => unknown;
// Helpers read a field by name only when it's real data on that item.
const pick = (k: unknown): Picker => {
  if (typeof k === "function") return k as Picker;
  if (typeof k !== "string" && typeof k !== "number") return (o) => o;
  const key = String(k);
  return (o) => (isObject(o) && hasOwn(o, key) ? o[key] : undefined);
};
const asList = (list: unknown): unknown[] => (Array.isArray(list) ? (list as unknown[]) : []);
const sum = (list: unknown, k?: unknown): number => asList(list).reduce<number>((a, o) => a + Number(pick(k)(o)), 0);
const avg = (list: unknown, k?: unknown): number => (asList(list).length ? sum(list, k) / asList(list).length : 0);
const min = (list: unknown, k?: unknown): number => Math.min(...asList(list).map((o) => Number(pick(k)(o))));
const max = (list: unknown, k?: unknown): number => Math.max(...asList(list).map((o) => Number(pick(k)(o))));
const count = (list: unknown, fn?: unknown): number => {
  const items = asList(list);
  return typeof fn === "function" ? items.filter((o) => Boolean((fn as Picker)(o))).length : items.length;
};
const compare = (a: unknown, b: unknown): number => {
  const x = a as number;
  const y = b as number;
  return x > y ? 1 : x < y ? -1 : 0;
};
const sortBy = (list: unknown, k?: unknown, desc = false): unknown[] => {
  const f = pick(k);
  return [...asList(list)].sort((a, b) => compare(f(a), f(b)) * (desc ? -1 : 1));
};
export const HELPERS: Record<string, FormulaFn> = {
  round: (x, d) => round(Number(x), d === undefined ? 2 : Number(d)),
  pct: (x, d) => pct(Number(x), d === undefined ? 1 : Number(d)),
  sum, avg, min, max, count,
  sortBy: (list, k, desc) => sortBy(list, k, Boolean(desc)),
};

// ---- data paths -----------------------------------------------------------------
/*
 * A data path only walks real JSON data: own keys of objects, and in-range positions
 * of lists. Things JavaScript adds (items.length, name.0 on text) are not data.
 */
export function isDataStep(cur: unknown, k: string): boolean {
  if (Array.isArray(cur)) return /^\d+$/.test(k) && Number(k) < cur.length;
  return isObject(cur) && hasOwn(cur, k);
}

/** Read one step of real data (a list position or an own key). */
function step(cur: unknown, k: string): unknown {
  if (Array.isArray(cur)) return (cur as unknown[])[Number(k)];
  return isObject(cur) ? cur[k] : undefined;
}

export function getPath(obj: Json, path: string): unknown {
  let cur: unknown = obj;
  for (const k of path.split(".")) {
    if (!isDataStep(cur, k)) return undefined;
    cur = step(cur, k);
  }
  return cur;
}

/** Set a dotted path, creating groups on the way. Never adds, removes or resizes list entries. */
export function setPath(obj: Json, path: string, value: unknown): void {
  const keys = path.split(".");
  let cur: unknown = obj;
  keys.forEach((k, i) => {
    const here = keys.slice(0, i + 1).join(".");
    const last = i === keys.length - 1;
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(k) || Number(k) >= cur.length) throw new Error("'" + here + "' is not an existing position in a list");
      const list = cur as unknown[];
      if (last) list[Number(k)] = value;
      else cur = list[Number(k)];
    } else if (isObject(cur)) {
      if (last) cur[k] = value;
      else {
        if (!hasOwn(cur, k)) cur[k] = {};
        cur = cur[k];
      }
    } else {
      throw new Error("'" + keys.slice(0, i).join(".") + "' is a value, not a group");
    }
  });
}

/** Why a value can't be written at `path`, or null. */
export function pathWriteError(data: Json, path: string): string | null {
  try {
    setPath(JSON.parse(JSON.stringify(data ?? {})) as Json, path, 0);
    return null;
  } catch (e) {
    return errorMessage(e);
  }
}

/** The single value at a data path that can be edited, or null (missing, group, or not data). */
export function editableValue(data: Json, path: string): { value: unknown } | null {
  const v = getPath(data, path);
  return v === undefined || isObject(v) ? null : { value: v };
}

/** "4" -> 4, "true" -> true, "[1,2]" -> [1,2], anything else stays text. */
export function parseValue(s: string): unknown {
  const t = s.trim();
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return t;
  }
}

/** JSON with 2-space indent; lists of plain values and objects inside lists stay on one line. */
export function formatJson(v: unknown, ind = "", inArray = false): string {
  if (!isObject(v)) return JSON.stringify(v);
  const arr = Array.isArray(v);
  const entries: [string | null, unknown][] = arr ? (v as unknown[]).map((x): [null, unknown] => [null, x]) : Object.entries(v);
  if (!entries.length) return arr ? "[]" : "{}";
  const one = (x: unknown): string => (isPlain(x) ? JSON.stringify(x) : formatJson(x, "", true));
  const inline = arr
    ? "[" + entries.map(([, x]) => one(x)).join(", ") + "]"
    : "{ " + entries.map(([k, x]) => JSON.stringify(k) + ": " + one(x)).join(", ") + " }";
  const simple = arr ? entries.every(([, x]) => isPlain(x)) : inArray && entries.every(([, x]) => isPlain(x));
  if (simple && inline.length <= 140) return inline;
  const inner = ind + "  ";
  const lines = entries.map(([k, x]) => inner + (arr ? "" : JSON.stringify(k) + ": ") + formatJson(x, inner, arr));
  return (arr ? "[" : "{") + "\n" + lines.join(",\n") + "\n" + ind + (arr ? "]" : "}");
}

// ---- reading a note -------------------------------------------------------------

/** The data file named in the note's frontmatter (data: ...), and its line, if any. Older keys still work. */
export function dataFileFromFrontmatter(text: string): { path: string; line: number } | null {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") return null;
  for (let i = 1; i < lines.length && lines[i] !== "---"; i++) {
    const m = lines[i].match(/^(?:data|data-file|gdd-data):\s*(.+?)\s*$/);
    if (m) return { path: m[1].replace(/^["']|["']$/g, ""), line: i };
  }
  return null;
}

export interface Block {
  lang: string;
  start: number;
  end: number;
  body: string[];
  unclosed?: boolean;
}

export interface Scan {
  lines: string[];
  fmEnd: number;
  blocks: Block[];
}

/**
 * Split a note into its parts: frontmatter end, fenced blocks (with language and lines),
 * and which lines are ordinary text. Line numbers are 0-based.
 */
export function scanNote(text: string): Scan {
  const lines = text.split(/\r?\n/);
  let fmEnd = -1;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) fmEnd = end;
  }
  const blocks: Block[] = [];
  let open: { fence: string; lang: string; start: number } | null = null;
  for (let i = fmEnd + 1; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(`{3,}|~{3,})\s*([\w-]*)/);
    if (!open && m) {
      open = { fence: m[1], lang: m[2], start: i };
    } else if (open && m && lines[i].trim().startsWith(open.fence) && lines[i].trim().replace(/[`~]/g, "") === "") {
      blocks.push({ lang: open.lang, start: open.start, end: i, body: lines.slice(open.start + 1, i) });
      open = null;
    }
  }
  if (open) blocks.push({ lang: open.lang, start: open.start, end: lines.length, body: lines.slice(open.start + 1), unclosed: true });
  return { lines, fmEnd, blocks };
}

/**
 * Every {{expression}} in ordinary text (not in frontmatter, code blocks, `inline code`
 * or $math$), with its 0-based line.
 */
export function findInlineExprs(text: string, scan: Scan = scanNote(text)): { expr: string; line: number; col: number }[] {
  const skip = new Set<number>();
  for (let i = 0; i <= scan.fmEnd; i++) skip.add(i);
  for (const b of scan.blocks) for (let i = b.start; i <= b.end; i++) skip.add(i);
  const out: { expr: string; line: number; col: number }[] = [];
  let inMath = false;
  scan.lines.forEach((line, i) => {
    if (skip.has(i)) return;
    // Blank out math and inline code so {{ }} inside them isn't counted.
    let s = "";
    for (let j = 0; j < line.length; j++) {
      if (line.startsWith("$$", j)) {
        inMath = !inMath;
        s += "  ";
        j++;
        continue;
      }
      if (inMath) {
        s += " ";
        continue;
      }
      if (line[j] === "`") {
        const close = line.indexOf("`", j + 1);
        if (close > j) {
          s += " ".repeat(close - j + 1);
          j = close;
          continue;
        }
      }
      if (line[j] === "$" && line[j + 1] !== " ") {
        const close = line.indexOf("$", j + 1);
        if (close > j + 1 && line[close - 1] !== " ") {
          s += " ".repeat(close - j + 1);
          j = close;
          continue;
        }
      }
      s += line[j];
    }
    VAR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = VAR_RE.exec(s))) out.push({ expr: m[1], line: i, col: m.index });
  });
  return out;
}

/** Strip a trailing // comment that isn't inside a string. */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "/" && line[i + 1] === "/") return line.slice(0, i);
  }
  return line;
}

/** Bracket depth of a line (ignoring strings), to join statements that span several lines. */
function bracketDepth(line: string): number {
  let d = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) d++;
    else if (")]}".includes(c)) d--;
  }
  return d;
}

const ASSIGN_RE = /^([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([\s\S]+)$/;

export interface DefineStatement {
  /** 0-based line of the statement. */
  line: number;
  /** 0-based line of the block's opening fence. */
  block: number;
  text: string;
  name: string | null;
  formula: string | null;
  error: string | null;
}

export interface DefineVersion {
  line: number;
  formula: string;
  value: unknown;
  error: string | null;
}

/** name -> its defines, in line order. */
export type Versions = Record<string, DefineVersion[]>;

/** The statements of every ```define block, in order. */
export function parseDefines(scan: Scan): DefineStatement[] {
  const out: DefineStatement[] = [];
  for (const b of scan.blocks.filter((x) => x.lang === "define")) {
    let cur: DefineStatement | null = null;
    let depth = 0;
    const finish = (st: DefineStatement): void => {
      const m = st.text.match(ASSIGN_RE);
      if (!m) st.error = "Expected name = formula";
      else {
        st.name = m[1];
        st.formula = m[2];
        if (hasOwn(HELPERS, st.name)) st.error = "'" + st.name + "' is a built-in function; pick another name";
      }
      out.push(st);
    };
    b.body.forEach((raw, i) => {
      const text = stripComment(raw).trim().replace(/;$/, "").trim();
      if (!cur && !text) return;
      if (!cur) {
        cur = { line: b.start + 1 + i, block: b.start, text, name: null, formula: null, error: null };
        depth = bracketDepth(text);
      } else {
        cur.text += " " + text;
        depth += bracketDepth(text);
      }
      if (depth <= 0) {
        finish(cur);
        cur = null;
      }
    });
    if (cur) finish(cur);
  }
  return out;
}

/** The define of `name` in effect at `line` (the last one above it), or null. */
export function activeDefine(versions: Versions, name: string, line: number): DefineVersion | null {
  const list = hasOwn(versions, name) ? versions[name] : null;
  if (!list) return null;
  let found: DefineVersion | null = null;
  for (const v of list) if (v.line < line) found = v;
  return found;
}

/**
 * Run the define blocks top to bottom. Each define applies from its line until a later
 * define of the same name.
 */
export function buildDefines(scan: Scan, base: Scope): { versions: Versions; statements: DefineStatement[]; scopeAt: (line: number) => Scope } {
  const versions: Versions = Object.create(null) as Versions;
  const statements = parseDefines(scan);
  const scopeAt = (line: number): Scope => {
    const scope = Object.create(base) as Scope;
    for (const name of Object.keys(versions)) {
      const v = activeDefine(versions, name, line);
      if (v) scope[name] = v.value;
    }
    return scope;
  };
  for (const st of statements) {
    if (st.error || st.name === null || st.formula === null) continue;
    let value: unknown;
    try {
      value = runFormula(st.formula, scopeAt(st.line));
      if (value === undefined) st.error = st.formula.trim() + " is undefined";
    } catch (e) {
      st.error = errorMessage(e);
    }
    (versions[st.name] = versions[st.name] || []).push({ line: st.line, formula: st.formula, value, error: st.error });
  }
  return { versions, statements, scopeAt };
}

/**
 * The names a note can use: the data file's top-level keys, then the built-in helpers.
 * `shadowed` lists helpers hidden by a data key of the same name.
 */
export function buildScope(data: Json): { scope: Scope; shadowed: string[] } {
  const scope: Scope = Object.create(null) as Scope;
  for (const [k, v] of Object.entries(HELPERS)) scope[k] = v;
  const shadowed: string[] = [];
  if (isObject(data) && !Array.isArray(data)) {
    for (const k of Object.keys(data)) {
      if (!IDENT_RE.test(k)) continue;
      if (k in HELPERS) shadowed.push(k);
      scope[k] = data[k];
    }
  }
  return { scope, shadowed };
}

/** Everything known about a note: its data, defines, and the names available at each line. */
export interface NoteContext {
  data: Json;
  dataFile: string | null;
  dataError: string | null;
  fmLine: number;
  base: Scope;
  shadowed: string[];
  scan: Scan;
  versions: Versions;
  defineStatements: DefineStatement[];
  /** Names available at a 0-based line; scopeAt(Infinity) has every define. */
  scopeAt: (line: number) => Scope;
}

export type ReadFile = (path: string) => string | null | undefined | Promise<string | null | undefined>;

/** Load a note's data and defines. `readFile` may be async. */
export async function loadNoteData(text: string, readFile: ReadFile, defaultDataFile: string | null = null): Promise<NoteContext> {
  const fm = dataFileFromFrontmatter(text);
  const dataFile = (fm && fm.path) || defaultDataFile || null;
  let data: Json = null;
  let dataError: string | null = null;
  if (!dataFile) {
    dataError = "No data file. Add 'data: path/to/file.json' to the note's frontmatter.";
  } else {
    const raw = await readFile(dataFile);
    if (raw === null || raw === undefined) dataError = "Data file not found: " + dataFile;
    else {
      try {
        data = JSON.parse(raw) as Json;
      } catch (e) {
        dataError = dataFile + " isn't valid JSON: " + errorMessage(e);
      }
    }
  }
  const { scope: base, shadowed } = buildScope(data);
  const scan = scanNote(text);
  const defs = buildDefines(scan, base);
  return {
    data, dataFile, dataError, fmLine: fm ? fm.line : 0, base, shadowed, scan,
    versions: defs.versions, defineStatements: defs.statements, scopeAt: defs.scopeAt,
  };
}

// ---- values in the text ---------------------------------------------------------

export function formatValue(v: unknown): string {
  if (typeof v === "number") return String(Number.isInteger(v) ? v : round(v, 4));
  if (typeof v === "string") return v;
  return JSON.stringify(v) ?? String(v);
}

export function summarize(v: unknown): string {
  if (Array.isArray(v)) return "[" + String(v.length) + " items]";
  if (isObject(v)) {
    const keys = Object.keys(v);
    return "{" + keys.slice(0, 4).join(", ") + (keys.length > 4 ? ", …" : "") + "}";
  }
  return formatValue(v);
}

export type EvalResult = { value: string; error?: undefined } | { error: string; value?: undefined };

/** Evaluate {{expr}} for display. */
export function evalExpr(expr: string, scope: Scope): EvalResult {
  try {
    const v = runFormula(expr, scope);
    if (v === undefined || v === null) return { error: expr.trim() + " is " + String(v) };
    if (typeof v === "function") return { error: expr.trim() + " is a function; call it with ( )" };
    return { value: formatValue(v) };
  } catch (e) {
    return { error: errorMessage(e) };
  }
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => HTML_ESCAPES[c]);

export function substitute(line: string, scope: Scope, onError?: (expr: string, message: string) => void): string {
  const inTable = line.trim().startsWith("|");
  return line.replace(VAR_RE, (all: string, expr: string) => {
    const out = evalExpr(expr, scope);
    if (out.error !== undefined) {
      if (onError) onError(expr, out.error);
      return '<span class="datavars-var datavars-var-error" title="' + escapeHtml("Error: " + out.error) + '">' + escapeHtml(all) + "</span>";
    }
    return inTable ? out.value.replace(/\|/g, "\\|") : out.value;
  });
}

/**
 * Expand an ```each block into markdown. Throws a readable error for a bad first line;
 * reports template errors through onError(lineIndex, expr, message) (lineIndex 0 = first line).
 */
export function expandEach(source: string, scope: Scope, onError?: (lineIndex: number, expr: string, message: string) => void): string {
  const lines = source.replace(/\s+$/, "").split("\n");
  const head = (lines.shift() || "").trim();
  const m = head.match(/^for\s+([A-Za-z_$][\w$]*)\s+in\s+(.+)$/);
  if (!m) throw new Error("First line must look like: for item in items");
  const name = m[1];
  let list: unknown;
  try {
    list = runFormula(m[2], scope);
  } catch (e) {
    throw new Error("In '" + m[2] + "': " + errorMessage(e));
  }
  if (!Array.isArray(list)) throw new Error("'" + m[2] + "' is not a list");
  const items = list as unknown[];

  const uses = new RegExp("\\{\\{[^}]*\\b(" + name + "|index)\\b");
  const out: string[] = [];
  const reported = new Set<string>();
  const report = (i: number) => (expr: string, msg: string): void => {
    const key = String(i) + "|" + expr;
    if (onError && !reported.has(key)) {
      reported.add(key);
      onError(i + 1, expr, msg);
    }
  };
  for (let i = 0; i < lines.length;) {
    if (uses.test(lines[i])) {
      const tpl: string[] = [];
      const first = i;
      while (i < lines.length && uses.test(lines[i])) tpl.push(lines[i++]);
      items.forEach((item, idx) => {
        const itemScope = Object.create(scope) as Scope;
        itemScope[name] = item;
        itemScope.index = idx + 1;
        tpl.forEach((l, j) => out.push(substitute(l, itemScope, report(first + j))));
      });
    } else {
      out.push(substitute(lines[i], scope, report(i)));
      i++;
    }
  }
  return out.join("\n");
}

// ---- tracing and editing --------------------------------------------------------

const PATHLIKE_RE = /^[A-Za-z_$][\w$]*(?:\.(?:[A-Za-z_$][\w$]*|\d+))*$/;

/**
 * The data path {{expr}} points at, following defines that are just another path
 * (price = pricing.base_price), when it's a single value really in the data. Else null.
 */
function aliasPath(expr: string, note: NoteContext, line: number, depth = 0): string | null {
  const path = expr.trim();
  if (!PATHLIKE_RE.test(path) || depth > 20) return null;
  const head = path.split(".")[0];
  const rest = path.slice(head.length);
  const def = activeDefine(note.versions, head, line);
  if (def) return aliasPath(def.formula + rest, note, def.line, depth + 1);
  return note.data && isDataStep(note.data, head) ? path : null;
}

export function resolveDataPath(expr: string, note: NoteContext, line: number): string | null {
  const path = aliasPath(expr, note, line);
  return path && editableValue(note.data, path) ? path : null;
}

/** Why {{expr}} can't be edited: "group" or "calculated". */
export function notEditableReason(expr: string, note: NoteContext, line: number): "group" | "calculated" {
  const path = aliasPath(expr, note, line);
  return path && isObject(getPath(note.data, path)) ? "group" : "calculated";
}

export type TrackedResult = { raw: unknown; inputs: Set<string>; error?: undefined } | { error: string; inputs: Set<string>; raw?: undefined };

/**
 * Evaluate {{expr}} (as written at `line`) while recording every data value it reads, as
 * data paths, following defines back to the data. `overrides` (path -> value) replaces data
 * values, for previewing a result before saving.
 */
export function evalTracked(
  expr: string,
  note: NoteContext,
  line: number,
  overrides: Record<string, unknown> = {},
  inputs: Set<string> = new Set(),
  stack: string[] = [],
): TrackedResult {
  const { data, base, versions } = note;
  const leaf = (path: string, v: unknown): unknown => {
    inputs.add(path);
    return hasOwn(overrides, path) ? overrides[path] : v;
  };
  const wrap = (value: object, path: string): object => new Proxy(value, {
    get(t, k, r): unknown {
      const v: unknown = Reflect.get(t, k, r);
      if (typeof k !== "string" || !isDataStep(t, k)) return v;
      const p = path + "." + k;
      return isObject(v) ? wrap(v, p) : leaf(p, v);
    },
  });
  const scope = new Proxy(Object.create(null) as Scope, {
    has: (_t, k) => typeof k === "string" && (activeDefine(versions, k, line) !== null || k in base),
    get(_t, k): unknown {
      if (typeof k !== "string") return undefined;
      const def = activeDefine(versions, k, line);
      if (def) {
        const key = k + "@" + String(def.line);
        if (def.error || stack.includes(key)) return def.value;
        const r = evalTracked(def.formula, note, def.line, overrides, inputs, [...stack, key]);
        return r.error !== undefined ? def.value : r.raw;
      }
      const v = base[k];
      if (!data || !isDataStep(data, k)) return v;
      return isObject(v) ? wrap(v, k) : leaf(k, v);
    },
  });
  try {
    return { raw: evaluate(parseFormula(expr), scope, expr), inputs };
  } catch (e) {
    return { error: errorMessage(e), inputs };
  }
}

/** The data values {{expr}} can be edited through: itself if it's a data value, else its inputs. */
export function editTargets(expr: string, note: NoteContext | null, line: number): { direct: boolean; paths: string[] } {
  if (!note || !note.data) return { direct: false, paths: [] };
  const direct = resolveDataPath(expr, note, line);
  if (direct) return { direct: true, paths: [direct] };
  const { inputs } = evalTracked(expr, note, line);
  return { direct: false, paths: [...inputs].filter((p) => editableValue(note.data, p)) };
}

/** " · Starter" for plans.0.price, using the list entry's name, id or title. */
export function listItemName(data: Json, path: string): string {
  const keys = path.split(".");
  for (let i = keys.length - 2; i >= 0; i--) {
    if (!/^\d+$/.test(keys[i])) continue;
    const entry = getPath(data, keys.slice(0, i + 1).join("."));
    if (!isObject(entry)) continue;
    const name = entry.name ?? entry.id ?? entry.title;
    if (typeof name === "string") return " · " + name;
  }
  return "";
}

// ---- autocomplete inside formulas ------------------------------------------------

/** Names used as arrow-function parameters in a formula: `p` in plans.filter(p => p.price). */
export function arrowParams(formula: string): Set<string> {
  const names = new Set<string>();
  const single = /([A-Za-z_$][\w$]*)\s*=>/g;
  const multi = /\(([^()]*)\)\s*=>/g;
  let m: RegExpExecArray | null;
  while ((m = single.exec(formula))) names.add(m[1]);
  while ((m = multi.exec(formula))) for (const p of m[1].split(",")) if (p.trim()) names.add(p.trim());
  return names;
}

export interface FormulaContext {
  formulaStart: number;
  tokenStart: number;
  /** The name or dotted path ending at the cursor ("pricing.ba"). */
  token: string;
  /** The part before its last dot ("pricing"), or null. */
  base: string | null;
  /** What follows the last dot ("ba"). */
  part: string;
  closed: boolean;
  wholeFormula: boolean;
  arrowParam: boolean;
}

/**
 * What's being typed at `ch` in `line`, if the cursor is inside a {{ formula.
 * Returns null outside formulas, inside "text", or after a number.
 */
export function formulaContext(line: string, ch: number): FormulaContext | null {
  const before = line.slice(0, ch);
  const open = before.lastIndexOf("{{");
  if (open < 0 || before.indexOf("}}", open) >= 0) return null;
  const formulaStart = open + 2;
  const formula = before.slice(formulaStart);

  // Not inside a string.
  let quote: string | null = null;
  for (let i = 0; i < formula.length; i++) {
    const c = formula[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
  }
  if (quote) return null;

  const m = formula.match(/[A-Za-z_$][\w$]*(?:\.(?:[A-Za-z_$][\w$]*|\d+))*\.?$|$/);
  const token = m ? m[0] : "";
  const tokenStart = ch - token.length;
  const prev = line[tokenStart - 1];
  // After a number (2.5) or a call/index result (foo().x, a[0].x): nothing to suggest.
  if (prev && /[\d.)\]]/.test(prev)) return null;

  const dot = token.lastIndexOf(".");
  const base = dot > 0 ? token.slice(0, dot) : null;
  const part = dot >= 0 ? token.slice(dot + 1) : token;
  const head = token.split(".")[0];
  const after = line.slice(ch);
  return {
    formulaStart,
    tokenStart,
    token,
    base,
    part,
    closed: /^[^{}]*\}\}/.test(after),
    wholeFormula: formula.trim() === token,
    arrowParam: head !== "" && arrowParams(formula).has(head),
  };
}

// ---- checking a note -------------------------------------------------------------

export interface Problem {
  /** 1-based line. */
  line: number;
  severity: "error" | "warning";
  message: string;
}

/** Check a note. `readFile(path)` returns the file's text or null if missing (may be async). */
export async function checkNote(
  text: string,
  { readFile, defaultDataFile = null }: { readFile: ReadFile; defaultDataFile?: string | null },
): Promise<{ problems: Problem[]; skipped: boolean }> {
  const scan = scanNote(text);
  const problems: Problem[] = [];
  const add = (line: number, severity: Problem["severity"], msg: string): void => {
    problems.push({ line: line + 1, severity, message: msg });
  };
  const eachBlocks = scan.blocks.filter((b) => b.lang === "each");
  const defineBlocks = scan.blocks.filter((b) => b.lang === "define");
  const inline = findInlineExprs(text, scan);
  if (!eachBlocks.length && !inline.length && !defineBlocks.length) return { problems, skipped: true };

  for (const b of scan.blocks) if (b.unclosed) add(b.start, "error", "Code block is never closed (missing ```)");

  const note = await loadNoteData(text, readFile, defaultDataFile);
  if (note.dataError) add(note.fmLine, "error", note.dataError);
  for (const name of note.shadowed) add(note.fmLine, "warning", "The data's '" + name + "' hides the built-in " + name + "() function");

  // Without data most formulas fail the same way; the data error above already says why.
  if (!note.dataError) {
    for (const st of note.defineStatements) {
      if (st.error) add(st.line, "error", (st.name ? st.name + ": " : "") + st.error);
      else if (st.name && isObject(note.data) && hasOwn(note.data, st.name)) {
        add(st.line, "warning", "'" + st.name + "' hides the data's '" + st.name + "' from here on");
      }
    }
    for (const { expr, line } of inline) {
      const out = evalExpr(expr, note.scopeAt(line));
      if (out.error !== undefined) add(line, "error", "{{" + expr + "}}: " + out.error);
    }
    for (const b of eachBlocks) {
      try {
        expandEach(b.body.join("\n"), note.scopeAt(b.start), (i, expr, msg) => add(b.start + 1 + i, "error", "{{" + expr + "}}: " + msg));
      } catch (e) {
        add(b.start + 1, "error", errorMessage(e));
      }
    }
    // A define nobody reads before it's redefined (or the note ends) is probably a leftover.
    const uses = [
      ...inline.map((x) => ({ line: x.line, text: x.expr })),
      ...eachBlocks.map((b) => ({ line: b.start, text: b.body.join("\n") })),
      ...note.defineStatements.filter((s) => s.formula !== null).map((s) => ({ line: s.line, text: s.formula ?? "" })),
    ];
    for (const st of note.defineStatements) {
      if (st.error || !st.name) continue;
      const name = st.name;
      const next = note.versions[name].find((v) => v.line > st.line);
      const until = next ? next.line : Infinity;
      const word = new RegExp("(^|[^\\w$.])" + name.replace(/\$/g, "\\$") + "(?![\\w$])");
      const used = uses.some((u) => u.line > st.line && u.line <= until && word.test(u.text));
      if (!used) add(st.line, "warning", "'" + name + "' is defined but not used" + (next ? " before it's redefined" : ""));
    }
  }
  problems.sort((a, b) => a.line - b.line || (a.severity === "error" ? -1 : 1));
  return { problems, skipped: false };
}
