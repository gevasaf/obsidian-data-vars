/*
 * Formulas: a safe subset of JavaScript expressions, parsed and evaluated without eval.
 *
 * Supported: numbers, strings, true/false/null, [lists], names, a.b and a[0],
 * + - * / % **, comparisons, && || ?? !, a ? b : c, function calls to the built-in
 * helpers and Math, safe list/text methods (filter, map, includes, ...), and
 * arrow functions (x => x.price > 10).
 *
 * Not supported, by design: assignment inside formulas, `this`, `new`, reading
 * prototypes or anything that isn't data, and calling arbitrary functions.
 */
import jsep from "jsep";
import jsepArrow from "@jsep-plugin/arrow";

jsep.plugins.register(jsepArrow);

/** Names a formula can read: data, defines, helpers. A Proxy works too (dependency tracking). */
export type Scope = Record<string, unknown>;
/** Any function a formula may call: built-in helpers, Math, and arrow functions. */
export type FormulaFn = (...args: unknown[]) => unknown;

export class FormulaError extends Error {}

const parseCache = new Map<string, jsep.Expression>();

/**
 * Allow data-path style list positions: products.0.price -> products[0].price.
 * Only after a name, ] or ), and never inside text or inside a number like 2.5.
 */
function normalizePositions(src: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      out += c;
      if (c === "\\") out += src[++i] ?? "";
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      continue;
    }
    if (c === "." && /\d/.test(src[i + 1] ?? "")) {
      // Look back over what's been written so far, so chains like m.a.0.0 work too.
      let j = out.length - 1;
      while (j >= 0 && /[\w$]/.test(out[j])) j--;
      const token = out.slice(j + 1);
      const afterName = token.length > 0 && !/^\d/.test(token);
      const afterClose = token.length === 0 && (out[out.length - 1] === "]" || out[out.length - 1] === ")");
      if (afterName || afterClose) {
        let k = i + 1;
        while (k < src.length && /\d/.test(src[k])) k++;
        out += "[" + src.slice(i + 1, k) + "]";
        i = k - 1;
        continue;
      }
    }
    out += c;
  }
  return out;
}

/** Parse a formula into a syntax tree (cached). Throws FormulaError with a readable message. */
export function parseFormula(src: string): jsep.Expression {
  const cached = parseCache.get(src);
  if (cached) return cached;
  let ast: jsep.Expression;
  try {
    ast = jsep(normalizePositions(src));
  } catch (e) {
    throw new FormulaError("Can't read formula: " + errorMessage(e));
  }
  if (parseCache.size > 2000) parseCache.clear();
  parseCache.set(src, ast);
  return ast;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Methods that only read, never change, the value they're called on.
const LIST_METHODS = new Set([
  "filter", "map", "find", "findIndex", "some", "every", "includes", "indexOf", "lastIndexOf",
  "slice", "concat", "join", "flat", "at", "reduce", "toSorted", "toReversed",
]);
const LIST_METHODS_NEEDING_FN = new Set(["filter", "map", "find", "findIndex", "some", "every", "reduce"]);
const TEXT_METHODS = new Set([
  "toUpperCase", "toLowerCase", "trim", "trimStart", "trimEnd", "startsWith", "endsWith",
  "includes", "indexOf", "slice", "split", "replace", "replaceAll", "padStart", "padEnd",
  "repeat", "charAt", "at", "concat",
]);
const NUMBER_METHODS = new Set(["toFixed", "toPrecision"]);
const BLOCKED = new Set(["__proto__", "prototype", "constructor", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);

export const SAFE_GLOBALS: Scope = {
  Math,
  Number: (v: unknown) => Number(v),
  String: (v: unknown) => String(v),
  Boolean: (v: unknown) => Boolean(v),
  isNaN: (v: unknown) => Number.isNaN(Number(v)),
  keys: (o: unknown) => (isObject(o) ? Object.keys(o) : []),
  values: (o: unknown) => (isObject(o) ? Object.values(o) : []),
};
const MATH_NAMES = new Set(Object.getOwnPropertyNames(Math));
const MATH = Math as unknown as Record<string, unknown>;

export const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";
const isFunction = (v: unknown): v is FormulaFn => typeof v === "function";

function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "string") return "text";
  if (typeof v === "number") return "a number";
  return typeof v === "object" ? "a group" : typeof v;
}

/** Read obj[key] if it's data (own property, list position, length) or an allowed constant. */
function readMember(obj: unknown, key: unknown, exprText: string): unknown {
  if (obj === null || obj === undefined) throw new FormulaError("Can't read '" + String(key) + "' of " + String(obj) + " (in " + exprText + ")");
  if (typeof key !== "string" && typeof key !== "number") throw new FormulaError("Invalid property in " + exprText);
  const k = String(key);
  if (BLOCKED.has(k)) throw new FormulaError("'" + k + "' isn't allowed in formulas");
  if (obj === Math) {
    if (!MATH_NAMES.has(k)) throw new FormulaError("Math." + k + " doesn't exist");
    return MATH[k];
  }
  if (Array.isArray(obj)) {
    if (k === "length") return obj.length;
    return /^\d+$/.test(k) ? (obj as unknown[])[Number(k)] : undefined; // methods are reached through calls only
  }
  if (typeof obj === "string") {
    if (k === "length") return obj.length;
    return /^\d+$/.test(k) ? obj[Number(k)] : undefined;
  }
  if (isObject(obj)) return hasOwn(obj, k) ? obj[k] : undefined;
  return undefined;
}

/** Call obj.method(...args) if the method is on the allow-list for that kind of value. */
function callMethod(obj: unknown, name: string, args: unknown[]): unknown {
  if (Array.isArray(obj) && LIST_METHODS.has(name)) {
    if (LIST_METHODS_NEEDING_FN.has(name) && !isFunction(args[0])) {
      throw new FormulaError(name + "() needs a function, like " + name + "(x => x.price)");
    }
    const method = (Array.prototype as unknown as Record<string, FormulaFn>)[name];
    return method.apply(obj, args);
  }
  if (typeof obj === "string" && TEXT_METHODS.has(name)) {
    const method = (String.prototype as unknown as Record<string, FormulaFn>)[name];
    return method.apply(obj, args);
  }
  if (typeof obj === "number" && NUMBER_METHODS.has(name)) {
    const method = (Number.prototype as unknown as Record<string, FormulaFn>)[name];
    return method.apply(obj, args);
  }
  if (obj === Math && MATH_NAMES.has(name)) {
    const fn = MATH[name];
    if (isFunction(fn)) return fn(...args);
  }
  throw new FormulaError("Can't use ." + name + "() on " + typeName(obj));
}

// Operators follow JavaScript: + joins text if either side is text, otherwise adds;
// comparisons compare numbers as numbers and text alphabetically.
const num = (v: unknown): number => v as number;
const BINARY: Record<string, (a: unknown, b: unknown) => unknown> = {
  "+": (a, b) => (typeof a === "string" || typeof b === "string" ? String(a) + String(b) : num(a) + num(b)),
  "-": (a, b) => num(a) - num(b),
  "*": (a, b) => num(a) * num(b),
  "/": (a, b) => num(a) / num(b),
  "%": (a, b) => num(a) % num(b),
  "**": (a, b) => num(a) ** num(b),
  "==": (a, b) => a == b,
  "!=": (a, b) => a != b,
  "===": (a, b) => a === b,
  "!==": (a, b) => a !== b,
  "<": (a, b) => num(a) < num(b),
  ">": (a, b) => num(a) > num(b),
  "<=": (a, b) => num(a) <= num(b),
  ">=": (a, b) => num(a) >= num(b),
};

interface ArrowNode extends jsep.Expression {
  type: "ArrowFunctionExpression";
  params: jsep.Expression[] | null;
  body: jsep.Expression;
}

/**
 * Evaluate a parsed formula. `scope` is looked up with `name in scope` / `scope[name]`,
 * so it can be a plain object or a Proxy (used for dependency tracking).
 */
export function evaluate(node: jsep.Expression, scope: Scope, src: string): unknown {
  const ev = (n: jsep.Expression): unknown => evaluate(n, scope, src);
  switch (node.type) {
    case "Literal":
      return (node as jsep.Literal).value;
    case "Identifier": {
      const name = (node as jsep.Identifier).name;
      if (name in scope) return scope[name];
      if (hasOwn(SAFE_GLOBALS, name)) return SAFE_GLOBALS[name];
      if (name === "undefined") return undefined;
      throw new FormulaError(name + " is not defined");
    }
    case "ThisExpression":
      throw new FormulaError("'this' isn't allowed in formulas");
    case "ArrayExpression":
      return (node as jsep.ArrayExpression).elements.map((e) => (e ? ev(e) : undefined));
    case "MemberExpression": {
      const m = node as jsep.MemberExpression;
      const obj = ev(m.object);
      const key = m.computed ? ev(m.property) : (m.property as jsep.Identifier).name;
      return readMember(obj, key, src);
    }
    case "CallExpression": {
      const call = node as jsep.CallExpression;
      const args = call.arguments.map(ev);
      if (call.callee.type === "MemberExpression") {
        const callee = call.callee as jsep.MemberExpression;
        const obj = ev(callee.object);
        const name = String(callee.computed ? ev(callee.property) : (callee.property as jsep.Identifier).name);
        if (BLOCKED.has(name)) throw new FormulaError("'" + name + "' isn't allowed in formulas");
        return callMethod(obj, name, args);
      }
      const fn = ev(call.callee);
      if (!isFunction(fn)) {
        const label = call.callee.type === "Identifier" ? (call.callee as jsep.Identifier).name : "That";
        throw new FormulaError(label + " is not a function");
      }
      return fn(...args);
    }
    case "UnaryExpression": {
      const u = node as jsep.UnaryExpression;
      const v = ev(u.argument);
      if (u.operator === "-") return -(v as number);
      if (u.operator === "+") return +(v as number);
      if (u.operator === "!") return !v;
      throw new FormulaError("Operator " + u.operator + " isn't supported");
    }
    case "BinaryExpression": {
      const b = node as jsep.BinaryExpression;
      const op = b.operator;
      if (op === "&&") return ev(b.left) && ev(b.right);
      if (op === "||") return ev(b.left) || ev(b.right);
      if (op === "??") return ev(b.left) ?? ev(b.right);
      const f = BINARY[op];
      if (!f) throw new FormulaError("Operator " + op + " isn't supported");
      return f(ev(b.left), ev(b.right));
    }
    case "ConditionalExpression": {
      const c = node as jsep.ConditionalExpression;
      return ev(c.test) ? ev(c.consequent) : ev(c.alternate);
    }
    case "ArrowFunctionExpression": {
      const a = node as ArrowNode;
      const params = (a.params ?? []).map((p) => {
        if (p.type !== "Identifier") throw new FormulaError("Arrow function parameters must be plain names");
        return (p as jsep.Identifier).name;
      });
      return (...args: unknown[]): unknown => {
        const local: Scope = Object.create(null) as Scope;
        params.forEach((p, i) => {
          local[p] = args[i];
        });
        // Parameters first, then the surrounding scope.
        const inner = new Proxy(local, {
          has: (t, k) => k in t || k in scope,
          get: (t, k: string) => (k in t ? t[k] : scope[k]),
        });
        return evaluate(a.body, inner, src);
      };
    }
    case "Compound":
      throw new FormulaError("One formula at a time (found ';' or ',')");
    default:
      throw new FormulaError(node.type + " isn't supported in formulas");
  }
}

/** Parse and evaluate in one step. */
export function runFormula(src: string, scope: Scope): unknown {
  return evaluate(parseFormula(src), scope, src);
}
