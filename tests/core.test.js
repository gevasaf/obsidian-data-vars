import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as C from "../src/core.js";
import { runFormula } from "../src/formula.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const read = (p) => fs.readFileSync(path.join(fixtures, p), "utf8");
const readFile = (p) => (fs.existsSync(path.join(fixtures, p)) ? read(p) : null);
const data = JSON.parse(read("data/balance.json"));
const { scope } = C.buildScope(data);


test("the example design doc renders every value", async () => {
  const text = read("GDD.md");
  const values = C.findInlineExprs(text).map(({ expr }) => C.evalExpr(expr, scope));
  assert.ok(values.length > 30);
  assert.deepEqual(values.filter((v) => v.error), []);
  assert.equal(C.evalExpr("round(dice.count * (dice.sides + 1) / 2)", scope).value, "7");
  assert.equal(C.evalExpr('pct(1 - Math.pow(vases.big.common_chance, vases.big.picks_offered))', scope).value, "96.9%");
  const { problems } = await C.checkNote(text, { readFile });
  assert.deepEqual(problems, []);
});

test("each blocks expand into tables and lists", () => {
  const table = C.expandEach('for item in sortBy(items, "cost")\n| {{index}} | {{item.name}} |\n| Total | {{sum(items, "cost")}} |', scope);
  assert.equal(table, "| 1 | Apple |\n| 2 | Shed Skin |\n| 3 | Loaded Die |\n| 4 | Golden Fang |\n| Total | 15 |");
  const list = C.expandEach('for item in items.filter(i => i.rarity === "common")\n- {{item.name}}', scope);
  assert.equal(list, "- Apple\n- Shed Skin");
});

test("the checker reports problems with line numbers", async () => {
  const { problems } = await C.checkNote(read("broken.md"), { readFile });
  const byLine = Object.fromEntries(problems.map((p) => [p.line, p]));
  assert.match(byLine[6].message, /dice\.cont is undefined/);
  assert.match(byLine[7].message, /rounnd is not defined/);
  assert.equal(byLine[8], undefined, "valid values are not reported");
  assert.equal(byLine[9], undefined, "code and math are ignored");
  assert.match(byLine[12].message, /First line must look like/);
  assert.match(byLine[18].message, /item\.nmae is undefined/);
  assert.equal(problems.length, 4);
});

test("a missing data file is one clear error", async () => {
  const { problems } = await C.checkNote(read("nodata.md"), { readFile });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].line, 2);
  assert.match(problems[0].message, /Data file not found: data\/missing\.json/);
});

test("notes without Data Vars are skipped", async () => {
  assert.equal((await C.checkNote(read("plain.md"), { readFile })).skipped, true);
});

test("a data key that hides a helper is a warning", async () => {
  const text = "---\ndata: d.json\n---\n{{sum}}";
  const { problems } = await C.checkNote(text, { readFile: () => '{ "sum": 5 }' });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].severity, "warning");
});

test("formulas can't reach anything but data", () => {
  const attacks = [
    'sortBy.constructor("return process")()', "round.call(null, 1)", "items.constructor", "items.__proto__",
    "items.push(1)", "this.x", "process", 'require("fs")', "globalThis", 'Function("x")', "items.map(i => i.constructor)",
  ];
  for (const a of attacks) assert.throws(() => runFormula(a, scope), undefined, a);
});

test("editing finds the data values behind a value", async () => {
  const note = await C.loadNoteData(read("GDD.md"), readFile);
  const at = Infinity;
  assert.deepEqual(C.editTargets("dice.count", note, at), { direct: true, paths: ["dice.count"] });
  assert.deepEqual(C.editTargets("round(dice.count * (dice.sides + 1) / 2)", note, at).paths, ["dice.count", "dice.sides"]);
  assert.deepEqual(C.editTargets("items.length", note, at).paths, [], "list length isn't editable");
  assert.deepEqual(C.editTargets("vases.big", note, at).paths, [], "groups aren't editable");
  assert.equal(C.evalTracked("dice.count * 2", note, at, { "dice.count": 5 }).raw, 10);
});

test("defines apply from their line until redefined", async () => {
  const text = read("defines.md");
  const note = await C.loadNoteData(text, readFile);
  const values = Object.fromEntries(C.findInlineExprs(text).map(({ expr, line }) => [line + 1 + ":" + expr, C.evalExpr(expr, note.scopeAt(line))]));
  assert.match(values["4:start"].error, /start is not defined/, "not yet defined");
  assert.equal(values["12:start"].value, "3");
  assert.equal(values["12:avgRoll"].value, "7");
  assert.equal(values["12:avgRoll * 2"].value, "14");
  assert.equal(values["19:start"].value, "12", "redefined");
  // An alias edits the data it points to; a calculated define edits its inputs.
  assert.deepEqual(C.editTargets("start", note, 11).paths, ["snake.start_length"]);
  assert.deepEqual(C.editTargets("start", note, 18).paths, ["snake.max_length"]);
  assert.deepEqual(C.editTargets("avgRoll", note, 11), { direct: false, paths: ["dice.count", "dice.sides"] });
  assert.equal(C.evalTracked("avgRoll * 2", note, 11, { "dice.count": 3 }).raw, 21);
  // each blocks see the defines above them.
  const each = note.scan.blocks.find((b) => b.lang === "each");
  assert.equal(C.expandEach(each.body.join("\n"), note.scopeAt(each.start)), "- Apple\n- Loaded Die\n- Shed Skin\n- Golden Fang");
});

test("the checker understands defines", async () => {
  const { problems } = await C.checkNote(read("defines.md"), { readFile });
  assert.deepEqual(problems.map((p) => [p.line, p.severity]), [[4, "error"], [9, "warning"], [16, "warning"], [16, "warning"]]);
  assert.match(problems[1].message, /'unused' is defined but not used/);
  assert.match(problems[2].message, /'dice' hides the data's 'dice'/);
});

test("writing data never resizes lists", () => {
  assert.match(C.pathWriteError(data, "items.length"), /not an existing position/);
  assert.match(C.pathWriteError(data, "items.9.cost"), /not an existing position/);
  assert.match(C.pathWriteError(data, "shop.fallback_item.x"), /is a value, not a group/);
  assert.equal(C.pathWriteError(data, "boss.hp"), null);
  const copy = structuredClone(data);
  C.setPath(copy, "items.0.cost", 2);
  assert.equal(copy.items[0].cost, 2);
  assert.equal(copy.items.length, 4);
});

test("JSON keeps one item per line in lists", () => {
  const out = C.formatJson({ a: { b: 1 }, items: [{ id: "x", cost: 1 }, { id: "y", cost: 2 }] });
  assert.equal(out, '{\n  "a": {\n    "b": 1\n  },\n  "items": [\n    { "id": "x", "cost": 1 },\n    { "id": "y", "cost": 2 }\n  ]\n}');
});

test("the command-line checker sets its exit code", () => {
  const cli = path.join(here, "..", "bin", "data-vars-check.js");
  const ok = spawnSync(process.execPath, [cli, path.join(fixtures, "GDD.md"), "--vault", fixtures], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Checked 1 note: 0 errors, 0 warnings/);
  const bad = spawnSync(process.execPath, [cli, fixtures, "--vault", fixtures, "--json"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  const json = JSON.parse(bad.stdout);
  assert.equal(json.checked, 4);
  assert.equal(json.errors, 6);
});

test("autocomplete finds the name being typed inside a formula", () => {
  const at = (line) => C.formulaContext(line, line.length);
  assert.deepEqual([at("{{dice.co").base, at("{{dice.co").part, at("{{dice.co").wholeFormula], ["dice", "co", true]);
  const mid = at("Avg {{round(dice.count * di");
  assert.deepEqual([mid.token, mid.tokenStart, mid.wholeFormula], ["di", 25, false]);
  assert.equal(at('{{"dice.c'), null, "inside text");
  assert.equal(at("{{2.5"), null, "after a number");
  assert.equal(at("{{foo().ba"), null, "after a call");
  assert.equal(at("{{dice.count}} after"), null, "outside a formula");
  assert.equal(at("{{items.filter(i => i.co").arrowParam, true);
  assert.equal(C.formulaContext("{{start + di}} tail", 12).closed, true);
});

test("new defines go in the section's define block, or a new one under its heading", () => {
  const lines = ["---", "data: d.json", "---", "# Title", "", "## Shop", "", "```define", "a = 1", "```", "", "Text {{"];
  assert.deepEqual(C.planDefineInsert(lines, 11, "b = 2"), { line: 9, text: "b = 2\n" });
  assert.deepEqual(C.planDefineInsert(["# T", "Text"], 1, "b = 2"), { line: 1, text: "\n```define\nb = 2\n```\n\n" });
  assert.deepEqual(C.planDefineInsert(["Text"], 0, "b = 2"), { line: 0, text: "```define\nb = 2\n```\n\n" });
});
