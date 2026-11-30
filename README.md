# Data Vars

Show live values from a JSON data file in your Obsidian notes, calculate with them, edit them in place, and check that nothing is broken.

Made for documents that describe data owned by something else: a game design document next to the balance file the game reads, a spec next to its config, a price list next to its data. The numbers live in one file. The document shows them, explains them, and never goes stale.

```markdown
---
data: data/balance.json
---
Each turn the player rolls {{dice.count}} dice with {{dice.sides}} sides.
The average roll is {{round(dice.count * (dice.sides + 1) / 2)}}.
```

In Reading view and Live Preview this shows as:

> Each turn the player rolls <u>2</u> dice with <u>6</u> sides.
> The average roll is <u>7</u>.

Change `data/balance.json` and every number in the note updates.

## Getting started

1. Put a JSON file in your vault, for example `data/balance.json`:
   ```json
   {
     "dice": { "count": 2, "sides": 6 },
     "items": [
       { "name": "Apple", "cost": 1, "rarity": "common" },
       { "name": "Golden Fang", "cost": 7, "rarity": "rare" }
     ]
   }
   ```
2. Name it at the top of a note, in the frontmatter: `data: data/balance.json` (a path from the vault root). You can also set a default data file in the plugin's settings.
3. Write `{{dice.count}}` anywhere in the note.

## Values and formulas

Anything between `{{` and `}}` is a formula. The data file's top-level keys are available by name.

| You write | You see |
|---|---|
| `{{dice.count}}` | `2` |
| `{{items.0.name}}` or `{{items[0].name}}` | `Apple` |
| `{{items.length}}` | `2` |
| `{{dice.count * dice.sides}}` | `12` |
| `{{pct(0.25)}}` | `25%` |
| `{{sum(items, "cost")}}` | `8` |
| `{{items.filter(i => i.rarity === "common").length}}` | `1` |
| `{{dice.count > 1 ? "dice" : "die"}}` | `dice` |

Formulas use JavaScript-style syntax: numbers, `"text"`, `true`/`false`, `+ - * / % **`, comparisons (`=== !== < > <= >=`), `&& || ?? !`, `a ? b : c`, `[lists]` and arrow functions like `i => i.cost > 3`.

**Built-in functions**

| Function | What it does |
|---|---|
| `round(x, digits = 2)` | Rounds to a number of decimal places |
| `pct(x, digits = 1)` | `0.256` → `25.6%` |
| `sum(list, field)` | Adds up a field (or a function: `sum(items, i => i.cost * 2)`) |
| `avg(list, field)` | Average of a field |
| `min(list, field)`, `max(list, field)` | Smallest / largest value of a field |
| `count(list, test)` | How many items pass a test: `count(items, i => i.cost < 5)` |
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
start = snake.orange.start_length          // a shortcut to a data value
avgRoll = round(dice.count * (dice.sides + 1) / 2)
```

The orange snake starts at {{start}} segments. The average roll is {{avgRoll}}.
````

Each line is `name = formula`; `//` starts a comment. A define applies **from its line down**, until a later define gives the same name a new formula:

````markdown
```define
start = snake.orange.start_length
```
Orange: {{start}}

```define
start = snake.green.start_length
```
Green: {{start}}
````

Defines can use the data and earlier defines. Ctrl+click works through them: on `{{start}}` it edits `snake.orange.start_length` (or the green one, further down), and on `{{avgRoll}}` it offers `dice.count` and `dice.sides`.

Define blocks are hidden while you read. Turn on **Show define blocks** in the settings to see each one as a single line, marked **define**, with its `name = value` pairs (hover a pair for its formula). To edit a hidden block, move the cursor into it with the arrow keys, or switch to Source mode. A define with an error always shows, in red.

## Tables and lists from data

An `each` code block repeats lines for every item in a list:

````markdown
```each
for item in sortBy(items, "cost")
| # | Item | Cost |
|---:|---|---:|
| {{index}} | {{item.name}} | {{item.cost}} |
| | **Total** | **{{sum(items, "cost")}}** |
```
````

The first line says which list to use and what to call each item: `for item in <formula>`. Lines that use `item` (or `{{index}}`, counting from 1) repeat for each item. Other lines, like the header and the total, appear once.

It works for any Markdown, not only tables:

````markdown
```each
for item in items.filter(i => i.rarity === "common")
- **{{item.name}}** ({{item.cost}} coins)
```
````

## Editing values from the note

- **Plain click** a value to see and edit its `{{formula}}` text, like any other text.
- **Ctrl+click** (Cmd+click on Mac) a value to change it in the data file. Hover a value to see whether it can be edited:
  - **A value from the data** (`{{dice.count}}`) opens a small window to change it.
  - **A calculated value** (`{{round(dice.count * 3.5)}}`) opens **Edit inputs**: every data value it's calculated from, with a live preview of the new result.
  - Values with nothing to edit, like `{{items.length}}` or `{{1 + 2}}`, don't open a window.
- **Autocomplete** works anywhere inside `{{ }}`, for the name you're typing: `{{round(dice.co` suggests `dice.count`. It lists the defines in effect at that spot, your data's names and fields (each with its value), the built-in functions and `Math.`. Picking a group like `dice` adds the dot, so you can go straight on to its fields. Fields of arrow-function parameters (the `i.` in `items.filter(i => i.cost)`) aren't suggested.
- **New names:** when what you're typing doesn't exist yet, the list ends with:
  - **+ Add "shop.tax" to the data:** enter a value and it's written to the data file.
  - **+ Define "tax" here:** enter a formula and `tax = ...` goes into the define block above (or a new one under the section's heading).

  Both windows have the same autocomplete in their fields.

Data Vars never adds, removes or resizes list entries, and it keeps a value's type (a number stays a number). When it saves the data file, it writes standard two-space JSON, with each list item kept on one line.

## Checking notes

Data files change. A key gets renamed for the game, a list item is removed, and a document that uses it quietly breaks. Data Vars can check notes for:

- `{{values}}` that don't work (typos, renamed keys, mistakes in formulas)
- `each` blocks with a wrong first line or broken lines
- a data file that's missing or isn't valid JSON
- `define` lines that don't work, names used before they're defined, defines that are never used (warning), and defines that hide a data key (warning)
- data keys that hide a built-in function (warning)

### In Obsidian

Run **Data Vars: Check this note** from the command palette. Problems are listed with their line; click one to jump to it.

### From the command line

The same checker runs in Node.js (version 20 or later), with no Obsidian needed:

```sh
npx -y github:gevasaf/obsidian-data-vars docs/
```

```
docs/GDD.md:14  error    {{dice.cont}}: dice.cont is undefined
docs/GDD.md:31  error    {{item.nmae}}: item.nmae is undefined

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

**Manually:** download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/gevasaf/obsidian-data-vars/releases/latest) into `<your vault>/.obsidian/plugins/data-vars/`, then enable **Data Vars** in **Settings → Community plugins**.

## Settings

- **Default data file:** the JSON file for notes that don't name one with `data:` in their frontmatter.
- **Show define blocks:** show each define block as a short list of names and values (off by default).

## Development

```sh
npm install
npm run build   # bundles src/ into main.js
npm test        # core, formulas and the command-line checker
npm run lint    # Obsidian's plugin review rules
```

`src/formula.js` parses and evaluates formulas, `src/core.js` reads notes (shared with the checker in `bin/`), and `src/main.js` is the Obsidian plugin.

## License

[MIT](LICENSE)
