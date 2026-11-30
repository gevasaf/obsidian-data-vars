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

export class FormulaError extends Error {}

const parseCache = new Map();

/**
 * Allow data-path style list positions: products.0.price -> products[0].price.
 * Only after a name, ] or ), and never inside text or inside a number like 2.5.
 */
function normalizePositions(src) {
  let out = "";
  let quote = null;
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
export function parseFormula(src) {
  if (parseCache.has(src)) return parseCache.get(src);
  let ast;
  try {
    ast = jsep(normalizePositions(src));
  } catch (e) {
    throw new FormulaError("Can't read formula: " + String((e && e.message) || e));
  }
  if (parseCache.size > 2000) parseCache.clear();
  parseCache.set(src, ast);
  return ast;
}

// Methods that only read, never change, the value they're called on.
const LIST_METHODS = new Set([
  "filter", "map", "find", "findIndex", "some", "every", "includes", "indexOf", "lastIndexOf",
  "slice", "concat", "join", "flat", "at", "reduce", "toSorted", "toReversed",
]);
const TEXT_METHODS = new Set([
  "toUpperCase", "toLowerCase", "trim", "trimStart", "trimEnd", "startsWith", "endsWith",
  "includes", "indexOf", "slice", "split", "replace", "replaceAll", "padStart", "padEnd",
  "repeat", "charAt", "at", "concat",
]);
const NUMBER_METHODS = new Set(["toFixed", "toPrecision"]);
const BLOCKED = new Set(["__proto__", "prototype", "constructor", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);

export const SAFE_GLOBALS = {
  Math,
  Number: (v) => Number(v),
  String: (v) => String(v),
  Boolean: (v) => Boolean(v),
  isNaN: (v) => Number.isNaN(Number(v)),
  keys: (o) => Object.keys(o),
  values: (o) => Object.values(o),
};
const MATH_NAMES = new Set(Object.getOwnPropertyNames(Math));

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isFunction = (v) => typeof v === "function";

function typeName(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "string") return "text";
  if (typeof v === "number") return "a number";
  return typeof v === "object" ? "a group" : typeof v;
}

/** Read obj[key] if it's data (own property, list position, length) or an allowed constant. */
function readMember(obj, key, exprText) {
  if (obj === null || obj === undefined) throw new FormulaError("Can't read '" + key + "' of " + obj + " (in " + exprText + ")");
  if (typeof key !== "string" && typeof key !== "number") throw new FormulaError("Invalid property in " + exprText);
  const k = String(key);
  if (BLOCKED.has(k)) throw new FormulaError("'" + k + "' isn't allowed in formulas");
  if (obj === Math) {
    if (!MATH_NAMES.has(k)) throw new FormulaError("Math." + k + " doesn't exist");
    return Math[k];
  }
  if (Array.isArray(obj) || typeof obj === "string") {
    if (k === "length" || /^\d+$/.test(k)) return obj[k];
    return undefined; // methods are reached through calls only
  }
  if (typeof obj === "object") return hasOwn(obj, k) ? obj[k] : undefined;
  return undefined;
}

/** Call obj.method(...args) if the method is on the allow-list for that kind of value. */
function callMethod(obj, name, args) {
  if (Array.isArray(obj) && LIST_METHODS.has(name)) {
    if (["filter", "map", "find", "findIndex", "some", "every", "reduce"].includes(name) && !isFunction(args[0])) {
      throw new FormulaError(name + "() needs a function, like " + name + "(x => x.price)");
    }
    return Array.prototype[name].apply(obj, args);
  }
  if (typeof obj === "string" && TEXT_METHODS.has(name)) return String.prototype[name].apply(obj, args);
  if (typeof obj === "number" && NUMBER_METHODS.has(name)) return Number.prototype[name].apply(obj, args);
  if (obj === Math && MATH_NAMES.has(name) && isFunction(Math[name])) return Math[name](...args);
  throw new FormulaError("Can't use ." + name + "() on " + typeName(obj));
}

const BINARY = {
  "+": (a, b) => a + b,
  "-": (a, b) => a - b,
  "*": (a, b) => a * b,
  "/": (a, b) => a / b,
  "%": (a, b) => a % b,
  "**": (a, b) => a ** b,
  "==": (a, b) => a == b,
  "!=": (a, b) => a != b,
  "===": (a, b) => a === b,
  "!==": (a, b) => a !== b,
  "<": (a, b) => a < b,
  ">": (a, b) => a > b,
  "<=": (a, b) => a <= b,
  ">=": (a, b) => a >= b,
};

/**
 * Evaluate a parsed formula. `scope` is looked up with `name in scope` / `scope[name]`,
 * so it can be a plain object or a Proxy (used for dependency tracking).
 */
export function evaluate(node, scope, src) {
  const ev = (n) => evaluate(n, scope, src);
  switch (node.type) {
    case "Literal":
      return node.value;
    case "Identifier": {
      const name = node.name;
      if (name in scope) return scope[name];
      if (hasOwn(SAFE_GLOBALS, name)) return SAFE_GLOBALS[name];
      if (name === "undefined") return undefined;
      throw new FormulaError(name + " is not defined");
    }
    case "ThisExpression":
      throw new FormulaError("'this' isn't allowed in formulas");
    case "ArrayExpression":
      return node.elements.map((e) => (e ? ev(e) : undefined));
    case "MemberExpression": {
      const obj = ev(node.object);
      const key = node.computed ? ev(node.property) : node.property.name;
      return readMember(obj, key, src);
    }
    case "CallExpression": {
      const args = node.arguments.map(ev);
      if (node.callee.type === "MemberExpression") {
        const obj = ev(node.callee.object);
        const name = node.callee.computed ? ev(node.callee.property) : node.callee.property.name;
        if (BLOCKED.has(String(name))) throw new FormulaError("'" + name + "' isn't allowed in formulas");
        return callMethod(obj, String(name), args);
      }
      const fn = ev(node.callee);
      if (!isFunction(fn)) throw new FormulaError((node.callee.name || "That") + " is not a function");
      return fn(...args);
    }
    case "UnaryExpression": {
      const v = ev(node.argument);
      if (node.operator === "-") return -v;
      if (node.operator === "+") return +v;
      if (node.operator === "!") return !v;
      throw new FormulaError("Operator " + node.operator + " isn't supported");
    }
    case "BinaryExpression": {
      const op = node.operator;
      if (op === "&&") return ev(node.left) && ev(node.right);
      if (op === "||") return ev(node.left) || ev(node.right);
      if (op === "??") return ev(node.left) ?? ev(node.right);
      const f = BINARY[op];
      if (!f) throw new FormulaError("Operator " + op + " isn't supported");
      return f(ev(node.left), ev(node.right));
    }
    case "ConditionalExpression":
      return ev(node.test) ? ev(node.consequent) : ev(node.alternate);
    case "ArrowFunctionExpression": {
      const params = (node.params || []).map((p) => {
        if (p.type !== "Identifier") throw new FormulaError("Arrow function parameters must be plain names");
        return p.name;
      });
      return (...args) => {
        const local = Object.create(null);
        params.forEach((p, i) => { local[p] = args[i]; });
        // Parameters first, then the surrounding scope.
        const inner = new Proxy(local, {
          has: (t, k) => k in t || k in scope,
          get: (t, k) => (k in t ? t[k] : scope[k]),
        });
        return evaluate(node.body, inner, src);
      };
    }
    case "Compound":
      throw new FormulaError("One formula at a time (found ';' or ',')");
    default:
      throw new FormulaError(node.type + " isn't supported in formulas");
  }
}

/** Parse and evaluate in one step. */
export function runFormula(src, scope) {
  return evaluate(parseFormula(src), scope, src);
}

