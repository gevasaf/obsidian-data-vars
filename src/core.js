/*
 * Data Vars core: everything that doesn't need Obsidian. Shared by the plugin and the
 * command-line checker, so both read notes exactly the same way.
 */
import { runFormula, evaluate, parseFormula } from "./formula.js";

const VAR_RE = /\{\{([^{}\n]+?)\}\}/g;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const PATH_RE = /^[A-Za-z_$][\w$]*(\.([A-Za-z_$][\w$]*|\d+))*$/;

// ---- small helpers ------------------------------------------------------------

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (v) => v === null || typeof v !== "object";
const message = (e) => String((e && e.message) || e);

const round = (x, digits = 2) => Math.round(x * 10 ** digits) / 10 ** digits;
const pct = (x, digits = 1) => round(x * 100, digits) + "%";
// Helpers read a field by name only when it's real data on that item.
const pick = (k) => (typeof k === "function" ? k : (o) => (k === undefined ? o : o !== null && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined));
const sum = (list, k) => list.reduce((a, o) => a + Number(pick(k)(o)), 0);
const avg = (list, k) => (list.length ? sum(list, k) / list.length : 0);
const min = (list, k) => Math.min(...list.map((o) => Number(pick(k)(o))));
const max = (list, k) => Math.max(...list.map((o) => Number(pick(k)(o))));
const count = (list, fn) => (fn ? list.filter(fn).length : list.length);
const sortBy = (list, k, desc = false) => {
  const f = pick(k);
  return [...list].sort((a, b) => (f(a) > f(b) ? 1 : f(a) < f(b) ? -1 : 0) * (desc ? -1 : 1));
};
const HELPERS = { round, pct, sum, avg, min, max, count, sortBy };

// ---- data paths -----------------------------------------------------------------
/*
 * A data path only walks real JSON data: own keys of objects, and in-range positions
 * of lists. Things JavaScript adds (items.length, name.0 on text) are not data.
 */
function isDataStep(cur, k) {
  if (Array.isArray(cur)) return /^\d+$/.test(k) && Number(k) < cur.length;
  return cur !== null && typeof cur === "object" && hasOwn(cur, k);
}

function getPath(obj, path) {
  let cur = obj;
  for (const k of path.split(".")) {
    if (!isDataStep(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}

/** Set a dotted path, creating groups on the way. Never adds, removes or resizes list entries. */
function setPath(obj, path, value) {
  const keys = path.split(".");
  let cur = obj;
  keys.forEach((k, i) => {
    const here = keys.slice(0, i + 1).join(".");
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(k) || Number(k) >= cur.length) throw new Error("'" + here + "' is not an existing position in a list");
    } else if (cur === null || typeof cur !== "object") {
      throw new Error("'" + keys.slice(0, i).join(".") + "' is a value, not a group");
    } else if (!hasOwn(cur, k) && i < keys.length - 1) {
      cur[k] = {};
    }
    if (i === keys.length - 1) cur[k] = value;
    else cur = cur[k];
  });
}

/** Why a value can't be written at `path`, or null. */
function pathWriteError(data, path) {
  try { setPath(JSON.parse(JSON.stringify(data || {})), path, 0); return null; } catch (e) { return message(e); }
}

/** The single value at a data path that can be edited, or null (missing, group, or not data). */
function editableValue(data, path) {
  const v = getPath(data, path);
  return v === undefined || (v !== null && typeof v === "object") ? null : { value: v };
}

/** "4" -> 4, "true" -> true, "[1,2]" -> [1,2], anything else stays text. */
function parseValue(s) {
  const t = s.trim();
  try { return JSON.parse(t); } catch { return t; }
}

/** JSON with 2-space indent; lists of plain values and objects inside lists stay on one line. */
function formatJson(v, ind = "", inArray = false) {
  if (isPlain(v)) return JSON.stringify(v);
  const arr = Array.isArray(v);
  const entries = arr ? v.map((x) => [null, x]) : Object.entries(v);
  if (!entries.length) return arr ? "[]" : "{}";
  const one = (x) => (isPlain(x) ? JSON.stringify(x) : formatJson(x, "", true));
  const inline = arr
    ? "[" + v.map(one).join(", ") + "]"
    : "{ " + entries.map(([k, x]) => JSON.stringify(k) + ": " + one(x)).join(", ") + " }";
  const simple = arr ? v.every(isPlain) : inArray && entries.every(([, x]) => isPlain(x));
  if (simple && inline.length <= 140) return inline;
  const inner = ind + "  ";
  const lines = entries.map(([k, x]) => inner + (arr ? "" : JSON.stringify(k) + ": ") + formatJson(x, inner, arr));
  return (arr ? "[" : "{") + "\n" + lines.join(",\n") + "\n" + ind + (arr ? "]" : "}");
}

// ---- reading a note -------------------------------------------------------------

/** The data file named in the note's frontmatter (data: ...), and its line, if any. Older keys still work. */
function dataFileFromFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") return null;
  for (let i = 1; i < lines.length && lines[i] !== "---"; i++) {
    const m = lines[i].match(/^(?:data|data-file|gdd-data):\s*(.+?)\s*$/);
    if (m) return { path: m[1].replace(/^["']|["']$/g, ""), line: i };
  }
  return null;
}

/**
 * Split a note into its parts: frontmatter end, fenced blocks (with language and lines),
 * and which lines are ordinary text. Line numbers are 0-based.
 */
function scanNote(text) {
  const lines = text.split(/\r?\n/);
  let fmEnd = -1;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) fmEnd = end;
  }
  const blocks = [];
  let open = null;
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
function findInlineExprs(text, scan = scanNote(text)) {
  const skip = new Set();
  for (let i = 0; i <= scan.fmEnd; i++) skip.add(i);
  for (const b of scan.blocks) for (let i = b.start; i <= b.end; i++) skip.add(i);
  const out = [];
  let inMath = false;
  scan.lines.forEach((line, i) => {
    if (skip.has(i)) return;
    // Blank out math and inline code so {{ }} inside them isn't counted.
    let s = "";
    for (let j = 0; j < line.length; j++) {
      if (line.startsWith("$$", j)) { inMath = !inMath; s += "  "; j++; continue; }
      if (inMath) { s += " "; continue; }
      if (line[j] === "`") {
        const close = line.indexOf("`", j + 1);
        if (close > j) { s += " ".repeat(close - j + 1); j = close; continue; }
      }
      if (line[j] === "$" && line[j + 1] !== " ") {
        const close = line.indexOf("$", j + 1);
        if (close > j + 1 && line[close - 1] !== " ") { s += " ".repeat(close - j + 1); j = close; continue; }
      }
      s += line[j];
    }
    VAR_RE.lastIndex = 0;
    let m;
    while ((m = VAR_RE.exec(s))) out.push({ expr: m[1], line: i, col: m.index });
  });
  return out;
}

/** Strip a trailing // comment that isn't inside a string. */
function stripComment(line) {
  let quote = null;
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
function bracketDepth(line) {
  let d = 0;
  let quote = null;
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

/**
 * The statements of every ```define block, in order: [{ line, block, name, formula, error }].
 * `line` is the 0-based line of the statement; `block` the 0-based line of its opening fence.
 */
function parseDefines(scan) {
  const out = [];
  for (const b of scan.blocks.filter((x) => x.lang === "define")) {
    let cur = null;
    let depth = 0;
    const finish = () => {
      const m = cur.text.match(ASSIGN_RE);
      if (!m) cur.error = "Expected name = formula";
      else {
        cur.name = m[1];
        cur.formula = m[2];
        if (hasOwn(HELPERS, cur.name)) cur.error = "'" + cur.name + "' is a built-in function; pick another name";
      }
      out.push(cur);
      cur = null;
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
      if (depth <= 0) finish();
    });
    if (cur) finish();
  }
  return out;
}

/** The define of `name` in effect at `line` (the last one above it), or null. */
function activeDefine(versions, name, line) {
  const list = hasOwn(versions, name) ? versions[name] : null;
  if (!list) return null;
  let found = null;
  for (const v of list) if (v.line < line) found = v;
  return found;
}

/**
 * Run the define blocks top to bottom. Each define applies from its line until a later
 * define of the same name. Returns { versions, statements, scopeAt(line) }.
 */
function buildDefines(scan, base) {
  const versions = Object.create(null); // name -> [{ line, formula, value, error }] in line order
  const statements = parseDefines(scan);
  const scopeAt = (line) => {
    const scope = Object.create(base);
    for (const name of Object.keys(versions)) {
      const v = activeDefine(versions, name, line);
      if (v) scope[name] = v.value;
    }
    return scope;
  };
  for (const st of statements) {
    if (st.error) continue;
    let value;
    try {
      value = runFormula(st.formula, scopeAt(st.line));
      if (value === undefined) st.error = st.formula.trim() + " is undefined";
    } catch (e) {
      st.error = message(e);
    }
    (versions[st.name] = versions[st.name] || []).push({ line: st.line, formula: st.formula, value, error: st.error });
  }
  return { versions, statements, scopeAt };
}

/**
 * The names a note can use: the data file's top-level keys, then the built-in helpers.
 * Returns { scope, shadowed } where `shadowed` lists helpers hidden by a data key of the same name.
 */
function buildScope(data) {
  const scope = Object.create(null);
  for (const [k, v] of Object.entries(HELPERS)) scope[k] = v;
  const shadowed = [];
  if (data && typeof data === "object" && !Array.isArray(data)) {
    for (const k of Object.keys(data)) {
      if (!IDENT_RE.test(k)) continue;
      if (k in HELPERS) shadowed.push(k);
      scope[k] = data[k];
    }
  }
  return { scope, shadowed };
}

/**
 * Load a note's data and defines. Returns the "note context" used everywhere else:
 * { data, dataFile, dataError, base, shadowed, scan, versions, defineStatements, scopeAt(line) }.
 * Lines are 0-based; scopeAt(Infinity) has every define. `readFile` may be async.
 */
async function loadNoteData(text, readFile, defaultDataFile = null) {
  const fm = dataFileFromFrontmatter(text);
  const dataFile = (fm && fm.path) || defaultDataFile || null;
  let data = null, dataError = null;
  if (!dataFile) {
    dataError = "No data file. Add 'data: path/to/file.json' to the note's frontmatter.";
  } else {
    const raw = await readFile(dataFile);
    if (raw === null || raw === undefined) dataError = "Data file not found: " + dataFile;
    else {
      try { data = JSON.parse(raw); } catch (e) { dataError = dataFile + " isn't valid JSON: " + message(e); }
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

function formatValue(v) {
  if (typeof v === "number") return String(Number.isInteger(v) ? v : round(v, 4));
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

function summarize(v) {
  if (Array.isArray(v)) return "[" + v.length + " items]";
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    return "{" + keys.slice(0, 4).join(", ") + (keys.length > 4 ? ", …" : "") + "}";
  }
  return formatValue(v);
}

/** Evaluate {{expr}} for display: { value } or { error }. */
function evalExpr(expr, vars) {
  try {
    const v = runFormula(expr, vars);
    if (v === undefined || v === null) return { error: expr.trim() + " is " + v };
    if (typeof v === "function") return { error: expr.trim() + " is a function; call it with ( )" };
    return { value: formatValue(v) };
  } catch (e) {
    return { error: message(e) };
  }
}

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function substitute(line, scope, onError) {
  const inTable = line.trim().startsWith("|");
  return line.replace(VAR_RE, (all, expr) => {
    const out = evalExpr(expr, scope);
    if (out.error) {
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
function expandEach(source, vars, onError) {
  const lines = source.replace(/\s+$/, "").split("\n");
  const head = (lines.shift() || "").trim();
  const m = head.match(/^for\s+([A-Za-z_$][\w$]*)\s+in\s+(.+)$/);
  if (!m) throw new Error("First line must look like: for item in items");
  const name = m[1];
  let list;
  try { list = runFormula(m[2], vars); } catch (e) { throw new Error("In '" + m[2] + "': " + message(e)); }
  if (!Array.isArray(list)) throw new Error("'" + m[2] + "' is not a list");

  const uses = new RegExp("\\{\\{[^}]*\\b(" + name + "|index)\\b");
  const out = [];
  const reported = new Set();
  const report = (i) => (expr, msg) => {
    const key = i + "|" + expr;
    if (onError && !reported.has(key)) { reported.add(key); onError(i + 1, expr, msg); }
  };
  for (let i = 0; i < lines.length;) {
    if (uses.test(lines[i])) {
      const tpl = [];
      const first = i;
      while (i < lines.length && uses.test(lines[i])) tpl.push(lines[i++]);
      list.forEach((item, idx) => {
        const scope = Object.create(vars);
        scope[name] = item;
        scope.index = idx + 1;
        tpl.forEach((l, j) => out.push(substitute(l, scope, report(first + j))));
      });
    } else {
      out.push(substitute(lines[i], vars, report(i)));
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
function aliasPath(expr, note, line, depth = 0) {
  const path = expr.trim();
  if (!PATHLIKE_RE.test(path) || depth > 20) return null;
  const head = path.split(".")[0];
  const rest = path.slice(head.length);
  const def = activeDefine(note.versions, head, line);
  if (def) return aliasPath(def.formula + rest, note, def.line, depth + 1);
  return note.data && isDataStep(note.data, head) ? path : null;
}

function resolveDataPath(expr, note, line) {
  const path = aliasPath(expr, note, line);
  return path && editableValue(note.data, path) ? path : null;
}

/** Why {{expr}} can't be edited: "group" or "calculated". */
function notEditableReason(expr, note, line) {
  const path = aliasPath(expr, note, line);
  const v = path ? getPath(note.data, path) : undefined;
  return v !== null && typeof v === "object" ? "group" : "calculated";
}

/**
 * Evaluate {{expr}} (as written at `line`) while recording every data value it reads, as
 * data paths, following defines back to the data. `overrides` (path -> value) replaces data
 * values, for previewing a result before saving. Returns { raw, inputs } or { error, inputs }.
 */
function evalTracked(expr, note, line, overrides = {}, inputs = new Set(), stack = []) {
  const { data, base, versions } = note;
  const leaf = (path, v) => {
    inputs.add(path);
    return hasOwn(overrides, path) ? overrides[path] : v;
  };
  const wrap = (value, path) => new Proxy(value, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (typeof k !== "string" || !isDataStep(t, k)) return v;
      const p = path + "." + k;
      return isPlain(v) ? leaf(p, v) : wrap(v, p);
    },
  });
  const scope = new Proxy(Object.create(null), {
    has: (t, k) => typeof k === "string" && (activeDefine(versions, k, line) !== null || k in base),
    get(t, k) {
      if (typeof k !== "string") return undefined;
      const def = activeDefine(versions, k, line);
      if (def) {
        const key = k + "@" + def.line;
        if (def.error || stack.includes(key)) return def.value;
        const r = evalTracked(def.formula, note, def.line, overrides, inputs, [...stack, key]);
        return r.error ? def.value : r.raw;
      }
      const v = base[k];
      if (!data || !isDataStep(data, k)) return v;
      return isPlain(v) ? leaf(k, v) : wrap(v, k);
    },
  });
  try {
    return { raw: evaluate(parseFormula(expr), scope, expr), inputs };
  } catch (e) {
    return { error: message(e), inputs };
  }
}

/** The data values {{expr}} can be edited through: itself if it's a data value, else its inputs. */
function editTargets(expr, note, line) {
  if (!note || !note.data) return { direct: false, paths: [] };
  const direct = resolveDataPath(expr, note, line);
  if (direct) return { direct: true, paths: [direct] };
  const { inputs } = evalTracked(expr, note, line);
  return { direct: false, paths: [...inputs].filter((p) => editableValue(note.data, p)) };
}

/** " · Apple" for items.0.cost, using the list entry's name or id. */
function listItemName(data, path) {
  const keys = path.split(".");
  for (let i = keys.length - 2; i >= 0; i--) {
    if (!/^\d+$/.test(keys[i])) continue;
    const entry = getPath(data, keys.slice(0, i + 1).join("."));
    const name = entry && (entry.name || entry.id || entry.title);
    if (typeof name === "string") return " · " + name;
  }
  return "";
}

// ---- autocomplete inside formulas ------------------------------------------------

/** Names used as arrow-function parameters in a formula: `i` in items.filter(i => i.cost). */
function arrowParams(formula) {
  const names = new Set();
  const single = /([A-Za-z_$][\w$]*)\s*=>/g;
  const multi = /\(([^()]*)\)\s*=>/g;
  let m;
  while ((m = single.exec(formula))) names.add(m[1]);
  while ((m = multi.exec(formula))) for (const p of m[1].split(",")) if (p.trim()) names.add(p.trim());
  return names;
}

/**
 * What's being typed at `ch` in `line`, if the cursor is inside a {{ formula.
 * Returns null outside formulas, inside "text", or after a number. Otherwise:
 * { formulaStart, tokenStart, token, base, part, closed, wholeFormula, arrowParam }
 * where `token` is the name or dotted path ending at the cursor ("pricing.ba"),
 * `base` the part before its last dot ("pricing", or null) and `part` what follows it ("ba").
 */
function formulaContext(line, ch) {
  const before = line.slice(0, ch);
  const open = before.lastIndexOf("{{");
  if (open < 0 || before.indexOf("}}", open) >= 0) return null;
  const formulaStart = open + 2;
  const formula = before.slice(formulaStart);

  // Not inside a string.
  let quote = null;
  for (let i = 0; i < formula.length; i++) {
    const c = formula[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
  }
  if (quote) return null;

  const m = formula.match(/[A-Za-z_$][\w$]*(?:\.(?:[A-Za-z_$][\w$]*|\d+))*\.?$|$/);
  const token = m[0];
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

/**
 * Where to add a new `name = formula` define: the last define block between the cursor's
 * section heading and the cursor, else a new block right under that heading (or at the top).
 * Returns { line, text } to insert at the start of `line` (0-based).
 */
function planDefineInsert(lines, cursorLine, stmt) {
  const scan = scanNote(lines.join("\n"));
  const inBlock = (i) => scan.blocks.some((b) => i >= b.start && i <= b.end);
  let heading = -1;
  for (let i = Math.min(cursorLine, lines.length - 1); i > scan.fmEnd; i--) {
    if (!inBlock(i) && /^#{1,6}\s/.test(lines[i])) {
      heading = i;
      break;
    }
  }
  const from = Math.max(heading, scan.fmEnd);
  const blocks = scan.blocks.filter((b) => b.lang === "define" && b.start > from && b.end < cursorLine && !b.unclosed);
  if (blocks.length) return { line: blocks[blocks.length - 1].end, text: stmt + "\n" };
  const block = "```define\n" + stmt + "\n```\n";
  const at = heading >= 0 ? heading + 1 : scan.fmEnd + 1;
  const blankAfter = lines[at] === undefined || lines[at].trim() === "";
  return { line: at, text: (heading >= 0 ? "\n" : "") + block + (blankAfter ? "" : "\n") };
}

// ---- checking a note -------------------------------------------------------------

/**
 * Check a note. `readFile(path)` returns the file's text or null if missing (may be async).
 * Returns { problems: [{ line, severity: "error"|"warning", message }], skipped } with 1-based lines.
 */
async function checkNote(text, { readFile, defaultDataFile = null } = {}) {
  const scan = scanNote(text);
  const problems = [];
  const add = (line, severity, msg) => problems.push({ line: line + 1, severity, message: msg });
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
      else if (note.data && typeof note.data === "object" && hasOwn(note.data, st.name)) {
        add(st.line, "warning", "'" + st.name + "' hides the data's '" + st.name + "' from here on");
      }
    }
    for (const { expr, line } of inline) {
      const out = evalExpr(expr, note.scopeAt(line));
      if (out.error) add(line, "error", "{{" + expr + "}}: " + out.error);
    }
    for (const b of eachBlocks) {
      try {
        expandEach(b.body.join("\n"), note.scopeAt(b.start), (i, expr, msg) => add(b.start + 1 + i, "error", "{{" + expr + "}}: " + msg));
      } catch (e) {
        add(b.start + 1, "error", message(e));
      }
    }
    // A define nobody reads before it's redefined (or the note ends) is probably a leftover.
    const uses = [
      ...inline.map((x) => ({ line: x.line, text: x.expr })),
      ...eachBlocks.map((b) => ({ line: b.start, text: b.body.join("\n") })),
      ...note.defineStatements.filter((s) => s.formula).map((s) => ({ line: s.line, text: s.formula })),
    ];
    for (const st of note.defineStatements) {
      if (st.error || !st.name) continue;
      const next = note.versions[st.name].find((v) => v.line > st.line);
      const until = next ? next.line : Infinity;
      const word = new RegExp("(^|[^\\w$.])" + st.name.replace(/\$/g, "\\$") + "(?![\\w$])");
      const used = uses.some((u) => u.line > st.line && u.line <= until && word.test(u.text));
      if (!used) add(st.line, "warning", "'" + st.name + "' is defined but not used" + (next ? " before it's redefined" : ""));
    }
  }
  problems.sort((a, b) => a.line - b.line || (a.severity === "error" ? -1 : 1));
  return { problems, skipped: false };
}

export {
  VAR_RE,
  IDENT_RE,
  PATH_RE,
  HELPERS,
  hasOwn,
  isPlain,
  round,
  pct,
  getPath,
  setPath,
  pathWriteError,
  editableValue,
  parseValue,
  formatJson,
  dataFileFromFrontmatter,
  scanNote,
  findInlineExprs,
  buildScope,
  loadNoteData,
  formatValue,
  summarize,
  evalExpr,
  substitute,
  expandEach,
  resolveDataPath,
  notEditableReason,
  evalTracked,
  editTargets,
  listItemName,
  activeDefine,
  arrowParams,
  formulaContext,
  planDefineInsert,
  parseDefines,
  buildDefines,
  checkNote,
};
export { runFormula };
