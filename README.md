# Data Vars

Show live values from a JSON data file in your Obsidian notes, calculate with them, edit them in place, and check that nothing is broken.

Made for documents that describe data owned by something else: a product spec next to the config file the app reads, a design document next to the data a game or simulation loads, a price list next to its source. The numbers live in one file. The document shows them, explains them, and never goes stale.

```markdown
---
data: data/values.json
---
Each account can have up to {{limits.max_users}} users and {{limits.storage_gb}} GB of storage.
With the launch discount, the base plan costs {{round(pricing.base_price * (1 - pricing.discount))}} a month.
```

In Reading view and Live Preview this shows as:

> Each account can have up to <u>10</u> users and <u>50</u> GB of storage.
> With the launch discount, the base plan costs <u>17</u> a month.

Change `data/values.json` and every number in the note updates.

## Getting started

1. Put a JSON file in your vault, for example `data/values.json`:
   ```json
   {
     "pricing": { "base_price": 20, "discount": 0.15 },
     "limits": { "max_users": 10, "storage_gb": 50 },
     "plans": [
       { "name": "Starter", "price": 9, "tier": "basic" },
       { "name": "Team", "price": 29, "tier": "pro" },
       { "name": "Business", "price": 79, "tier": "pro" }
     ]
   }
   ```
2. Name it at the top of a note, in the frontmatter: `data: data/values.json` (a path from the vault root). You can also set a default data file in the plugin's settings.
3. Write `{{limits.max_users}}` anywhere in the note.

## Values and formulas

Anything between `{{` and `}}` is a formula. The data file's top-level keys are available by name.

| You write | You see |
|---|---|
| `{{limits.max_users}}` | `10` |
| `{{plans.0.name}}` or `{{plans[0].name}}` | `Starter` |
| `{{plans.length}}` | `3` |
| `{{limits.storage_gb / limits.max_users}}` | `5` |
| `{{pct(pricing.discount)}}` | `15%` |
| `{{sum(plans, "price")}}` | `117` |
| `{{plans.filter(p => p.tier === "pro").length}}` | `2` |
| `{{limits.max_users > 1 ? "users" : "user"}}` | `users` |

Formulas use JavaScript-style syntax: numbers, `"text"`, `true`/`false`, `+ - * / % **`, comparisons (`=== !== < > <= >=`), `&& || ?? !`, `a ? b : c`, `[lists]` and arrow functions like `p => p.price > 20`.

**Built-in functions**

| Function | What it does |
|---|---|
| `round(x, digits = 2)` | Rounds to a number of decimal places |
| `pct(x, digits = 1)` | `0.256` → `25.6%` |
| `sum(list, field)` | Adds up a field (or a function: `sum(plans, p => p.price * 12)`) |
| `avg(list, field)` | Average of a field |
| `min(list, field)`, `max(list, field)` | Smallest / largest value of a field |
| `count(list, test)` | How many items pass a test: `count(plans, p => p.price < 30)` |
| `sortBy(list, field, descending = false)` | A sorted copy of a list |
| `keys(group)`, `values(group)` | The names / values in a group |
| `Number(x)`, `String(x)`, `Boolean(x)`, `isNaN(x)` | Conversions |
| `Math.*` | Everything in `Math`: `Math.ceil`, `Math.pow`, `Math.PI`, ... |

**On lists:** `filter`, `map`, `find`, `findIndex`, `some`, `every`, `includes`, `indexOf`, `slice`, `concat`, `join`, `flat`, `at`, `reduce`, `toSorted`, `toReversed`.
**On text:** `toUpperCase`, `toLowerCase`, `trim`, `startsWith`, `endsWith`, `includes`, `slice`, `split`, `replace`, `padStart`, `padEnd`, and similar.
**On numbers:** `toFixed`, `toPrecision`.

If a data key has the same name as a built-in function, the data wins. The checker warns you when that happens.

### Formulas are not JavaScript

Formulas are read by Data Vars' own evaluator, not run as code. They can only read your data and call the functions listed above. They can't change anything, reach other files, use the network, or run other code. That makes a shared vault safe to open, and it's why Data Vars works the same everywhere, including on mobile.

## Short names with define

Long paths and repeated formulas can get a short name in a `define` block:

````markdown
```define
users = limits.max_users                   // a shortcut to a data value
yearly = pricing.base_price * 12
```

Up to {{users}} users, {{yearly}} a year.
````

Each line is `name = formula`; `//` starts a comment. A define applies **from its line down**, until a later define gives the same name a new formula:

````markdown
```define
plan = plans.0
```
{{plan.name}} costs {{plan.price}}.

```define
plan = plans.1
```
{{plan.name}} costs {{plan.price}}.
````

Defines can use the data and earlier defines. Ctrl+click works through them: on the first `{{plan.price}}` it edits `plans.0.price`, on the second `plans.1.price`, and on `{{yearly}}` it offers `pricing.base_price`.

**Showing and hiding.** Define blocks are hidden by default, so a reader only sees the text. In Live Preview a hidden block is a thin dashed line: click it to show define blocks. Shown, each block is one line marked **define**, with its `name = value` pairs (hover a pair for its formula). Ctrl+click a shown define block to hide them again. The **Show define blocks** setting switches the same thing. In Reading view hidden blocks don't appear at all. A define with an error always shows, in red.

To edit a define block's text, switch to Source mode, or move the cursor into the block with the arrow keys.

## Tables and lists from data

An `each` code block repeats lines for every item in a list:

````markdown
```each
for plan in sortBy(plans, "price")
| # | Plan | Price |
|---:|---|---:|
| {{index}} | {{plan.name}} | {{plan.price}} |
| | **Total** | **{{sum(plans, "price")}}** |
```
````

The first line says which list to use and what to call each item: `for plan in <formula>`. Lines that use `plan` (or `{{index}}`, counting from 1) repeat for each item. Other lines, like the header and the total, appear once.

It works for any Markdown, not only tables:

````markdown
```each
for plan in plans.filter(p => p.tier === "pro")
- **{{plan.name}}**: {{plan.price}} a month
```
````

## Editing values from the note

- **Plain click** a value to see and edit its `{{formula}}` text, like any other text.
- **Ctrl+click** (Cmd+click on Mac) a value to change it in the data file. Hover a value to see whether it can be edited:
  - **A value from the data** (`{{limits.max_users}}`) opens a small window to change it.
  - **A calculated value** (`{{round(pricing.base_price * 1.2)}}`) opens **Edit inputs**: every data value it's calculated from, with a live preview of the new result.
  - Values with nothing to edit, like `{{plans.length}}` or `{{1 + 2}}`, don't open a window.
- **Autocomplete** works anywhere inside `{{ }}`, for the name you're typing: `{{round(pricing.ba` suggests `pricing.base_price`. It lists the defines in effect at that spot, your data's names and fields (each with its value), the built-in functions and `Math.`. Picking a group like `pricing` adds the dot, so you can go straight on to its fields. Fields of arrow-function parameters (the `p.` in `plans.filter(p => p.price)`) aren't suggested.
- **New values:** when the path you're typing doesn't exist yet, the list ends with **+ Add "pricing.tax" to the data**. Enter a value and it's written to the data file and put in the note. The window's path field has the same autocomplete.

Data Vars never adds, removes or resizes list entries, and it keeps a value's type (a number stays a number). When it saves the data file, it writes standard two-space JSON, with each list item kept on one line.

## Checking notes

Data files change. A key gets renamed in the app, a list item is removed, and a document that uses it quietly breaks. Data Vars can check notes for:

- `{{values}}` that don't work (typos, renamed keys, mistakes in formulas)
- `each` blocks with a wrong first line or broken lines
- `define` lines that don't work, names used before they're defined, defines that are never used (warning), and defines that hide a data key (warning)
- a data file that's missing or isn't valid JSON
- data keys that hide a built-in function (warning)

### In Obsidian

Run **Data Vars: Check this note** from the command palette. Problems are listed with their line; click one to jump to it.

### From the command line

The same checker runs in Node.js (version 20 or later), with no Obsidian needed:

```sh
npx -y github:gevasaf/obsidian-data-vars docs/
```

```
docs/spec.md:14  error    {{limits.max_user}}: limits.max_user is undefined
docs/spec.md:31  error    {{plan.nmae}}: plan.nmae is undefined

Checked 3 notes: 2 errors, 0 warnings.
```

| Option | Meaning |
|---|---|
| `--vault <dir>` | Folder that data paths are relative to. Default: the nearest folder containing `.obsidian`, else the current folder. |
| `--data <file>` | Data file for notes without `data:` in their frontmatter |
| `--strict` | Warnings fail too |
| `--json` | Machine-readable output |

It exits with `1` when it finds errors (or warnings, with `--strict`), so it works in CI and git hooks:

```yaml
# .github/workflows/check-docs.yml
name: Check docs
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npx -y github:gevasaf/obsidian-data-vars docs/
```

**Working with an AI agent?** Tell it to run the checker after editing a note, and to fix every error before finishing. A line like this in your agent instructions does it:

> After editing any note in `docs/`, run `npx -y github:gevasaf/obsidian-data-vars docs/` and fix every error it reports. Values in `{{...}}` come from the JSON file named in the note's `data:` frontmatter; never replace them with literal numbers.

## Installing

Data Vars is in Obsidian's community plugin list, and needs Obsidian 1.13 or later.

1. In Obsidian, open **Settings → Community plugins**. If community plugins are off, turn them on.
2. Click **Browse**, search for **Data Vars**, and click **Install**.
3. Click **Enable**.

Or open [Data Vars in the plugin directory](https://community.obsidian.md/plugins/data-vars) and click to add it to Obsidian. Updates then arrive through Obsidian as usual.

**Beta versions with BRAT:** to try changes before they're released, install the **BRAT** plugin, run **BRAT: Add a beta plugin for testing** from the command palette, and enter `gevasaf/obsidian-data-vars`.

**Manually:** download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/gevasaf/obsidian-data-vars/releases/latest) into a `data-vars` folder inside your vault's plugins folder (`.obsidian/plugins/data-vars/` by default), then enable **Data Vars** in **Settings → Community plugins**.

## Settings

Both settings also show up in Obsidian's settings search.

- **Default data file:** the JSON file for notes that don't name one with `data:` in their frontmatter.
- **Show define blocks:** show define blocks as one line of names and values (off by default). Also switched by clicking a hidden block's dashed line, or Ctrl+clicking a shown one.

## Development

Data Vars is written in TypeScript.

```sh
npm install
npm run build       # bundles src/ into main.js, and scripts/ into bin/data-vars-check.js
npm run typecheck   # TypeScript
npm test            # core, formulas and the command-line checker
npm run lint        # Obsidian's plugin review rules
```

`src/formula.ts` parses and evaluates formulas, `src/core.ts` reads notes (shared with the command-line checker in `scripts/`), and `src/main.ts` is the Obsidian plugin. Releases are built and signed by GitHub Actions (**Actions → Release → Run workflow**).

## License

[MIT](LICENSE)
