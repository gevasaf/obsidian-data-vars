/*
 * data-vars-check: check notes that use Data Vars for broken {{values}}, each blocks and data files.
 *
 *   data-vars-check docs/                 check every .md under docs/
 *   data-vars-check spec.md --strict      warnings fail too
 *   data-vars-check docs/ --json          machine-readable output (for agents and CI)
 *
 * Exit code: 0 = no errors, 1 = errors found (or warnings with --strict), 2 = bad usage.
 * Bundled into bin/data-vars-check.js (npm run build) so it runs on plain Node.
 */
import fs from "node:fs";
import path from "node:path";
import { checkNote, type Problem } from "../src/core.ts";

const out = (s: string): void => {
  process.stdout.write(s + "\n");
};
const err = (s: string): void => {
  process.stderr.write(s + "\n");
};

const HELP = `Usage: data-vars-check [options] <file-or-folder...>

Checks Markdown notes that use Data Vars: every {{value}} and each block must work,
and the data file named in the frontmatter (data: path/to/file.json) must exist and be valid JSON.

Options:
  --vault <dir>   Folder that data paths are relative to (default: the nearest folder
                  with a .obsidian folder, else the current folder)
  --data <file>   Data file for notes that don't name one in their frontmatter
  --strict        Treat warnings as errors
  --json          Print results as JSON
  -h, --help      Show this help
`;

interface Options {
  targets: string[];
  vault: string | null;
  data: string | null;
  strict: boolean;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { targets: [], vault: null, data: null, strict: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--strict") opts.strict = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--vault" || a === "--data") {
      const v = argv[++i];
      if (!v) throw new Error(a + " needs a value");
      if (a === "--vault") opts.vault = v;
      else opts.data = v;
    } else if (a.startsWith("-")) throw new Error("Unknown option " + a);
    else opts.targets.push(a);
  }
  return opts;
}

/** The nearest folder above `start` that holds an Obsidian vault's config folder, else the current folder. */
function findVault(start: string): string {
  // Runs outside Obsidian, so there's no Vault#configDir to ask; this is the default folder name.
  const configFolder = ".obsidian";
  let dir = path.resolve(start);
  if (fs.existsSync(dir) && fs.statSync(dir).isFile()) dir = path.dirname(dir);
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, configFolder))) return d;
    if (path.dirname(d) === d) return process.cwd();
  }
}

function collectNotes(target: string, found: string[]): void {
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    if (target.endsWith(".md")) found.push(target);
    return;
  }
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    collectNotes(path.join(target, entry.name), found);
  }
}

async function main(): Promise<number> {
  let opts: Options;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    err((e instanceof Error ? e.message : String(e)) + "\n\n" + HELP);
    return 2;
  }
  if (opts.help || !opts.targets.length) {
    (opts.help ? out : err)(HELP);
    return opts.help ? 0 : 2;
  }

  const notes: string[] = [];
  for (const t of opts.targets) {
    if (!fs.existsSync(t)) {
      err("Not found: " + t);
      return 2;
    }
    collectNotes(t, notes);
  }
  const vault = path.resolve(opts.vault ?? findVault(opts.targets[0]));
  const readFile = (p: string): string | null => {
    const full = path.resolve(vault, p);
    return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
  };

  const results: { file: string; problems: Problem[] }[] = [];
  for (const note of notes) {
    const { problems, skipped } = await checkNote(fs.readFileSync(note, "utf8"), { readFile, defaultDataFile: opts.data });
    if (!skipped) results.push({ file: path.relative(process.cwd(), note) || note, problems });
  }
  const errors = results.reduce((n, r) => n + r.problems.filter((p) => p.severity === "error").length, 0);
  const warnings = results.reduce((n, r) => n + r.problems.filter((p) => p.severity === "warning").length, 0);

  if (opts.json) {
    out(JSON.stringify({ vault, checked: results.length, errors, warnings, results }, null, 2));
  } else {
    for (const r of results) {
      for (const p of r.problems) out(`${r.file}:${String(p.line)}  ${p.severity.padEnd(7)}  ${p.message}`);
    }
    const plural = (n: number, word: string): string => String(n) + " " + word + (n === 1 ? "" : "s");
    const summary = "Checked " + plural(results.length, "note") + ": " + plural(errors, "error") + ", " + plural(warnings, "warning") + ".";
    out((errors || warnings ? "\n" : "") + summary);
  }
  return errors || (opts.strict && warnings) ? 1 : 0;
}

process.exitCode = await main();
