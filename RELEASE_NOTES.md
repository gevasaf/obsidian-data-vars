First release of Data Vars.

- `{{values}}` and formulas from a JSON data file named in the note's frontmatter (`data: path/to/file.json`)
- `define` blocks for short names, each applying from its line until redefined
- `each` blocks that build tables and lists from data
- Ctrl+click to edit a value, or the inputs of a calculated value, with a live preview
- Autocomplete for every name inside a formula, with "Add to the data" and "Define here" for new names
- **Check this note** command, plus a command-line checker: `npx -y github:gevasaf/obsidian-data-vars docs/`

Formulas are read by Data Vars' own evaluator, not run as code: they can only read your data.
