/*
 * Data Vars: live values from a JSON data file in your notes.
 * See README.md for usage. Reading notes is done by core.ts and formula.ts,
 * which the command-line checker shares.
 */
import {
  App, Plugin, PluginSettingTab, Setting, Notice, Modal, Platform, EditorSuggest, AbstractInputSuggest, MarkdownView,
  MarkdownRenderer, MarkdownRenderChild, TFile, normalizePath, editorInfoField, editorLivePreviewField,
  type Editor, type EditorPosition, type EditorSuggestContext, type EditorSuggestTriggerInfo, type MarkdownPostProcessorContext,
  type SettingDefinitionItem, type TextComponent, type ButtonComponent,
} from "obsidian";
import { ViewPlugin, Decoration, WidgetType, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { StateEffect, RangeSetBuilder } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  VAR_RE, PATH_RE, HELPERS, isPlain, isObject, getPath, parseValue, formatJson, setPath, pathWriteError, loadNoteData,
  formatValue, summarize, evalExpr, expandEach, notEditableReason, evalTracked, editTargets, listItemName,
  checkNote, runFormula, formulaContext,
  type NoteContext, type EvalResult, type FormulaContext, type Scope, type Json, type Problem,
} from "./core.ts";

interface DataVarsSettings {
  dataFile: string;
  showDefines: boolean;
}
const DEFAULT_SETTINGS: DataVarsSettings = { dataFile: "", showDefines: false };

/** A note's data plus the normalized path of its data file (to know when it changes). */
type LoadedNote = NoteContext & { dataPath: string | null };

const SKIP_DOM = "code, pre, .math, mjx-container, .datavars-var";
const SKIP_NODE = /code|math|frontmatter|comment/i;
const MOD_KEY = Platform.isMacOS ? "Cmd" : "Ctrl";
const refreshEffect = StateEffect.define<null>();

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---- settings -------------------------------------------------------------------

/** Declarative settings: Obsidian draws them, stores them in plugin.settings, and makes them searchable. */
class DataVarsSettingTab extends PluginSettingTab {
  plugin: DataVarsPlugin;

  constructor(app: App, plugin: DataVarsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: "Default data file",
        desc: "JSON file for notes that don't name one with 'data:' in their frontmatter, for example data/values.json.",
        control: { type: "file", key: "dataFile", placeholder: "data/values.json", filter: (f: TFile) => f.extension === "json" },
      },
      {
        name: "Show define blocks",
        desc: "Show each define block as one line of names and values. When off, define blocks are hidden in Reading view and shown as a thin line in Live Preview. Click a hidden block's line to show them, or " + MOD_KEY + "+click a shown one to hide them. Blocks with errors always show.",
        control: { type: "toggle", key: "showDefines" },
      },
    ];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    await super.setControlValue(key, value);
    if (key === "dataFile") this.plugin.cache.clear();
    this.plugin.refreshAll();
  }
}

// ---- values in the text -----------------------------------------------------------

/** Render a value span. `note` is the note's loaded context, `line` where the value is (used on hover). */
function fillSpan(span: HTMLElement, out: EvalResult, expr: string, note: NoteContext | null, line: number): void {
  span.className = out.error !== undefined ? "datavars-var datavars-var-error" : "datavars-var";
  span.textContent = out.error !== undefined ? "{{" + expr + "}}" : out.value;
  attachTooltip(span, (tip) => {
    if (out.error !== undefined) {
      tip.createDiv({ cls: "datavars-var-error", text: "Error: " + out.error });
      return;
    }
    tip.createDiv({ cls: "datavars-tooltip-source", text: "{{" + expr + "}}" });
    const t = editTargets(expr, note, line);
    if (t.direct) {
      tip.createDiv({ cls: "datavars-tooltip-action", text: MOD_KEY + "+click to edit value" });
    } else if (t.paths.length) {
      tip.createDiv({ cls: "datavars-tooltip-note", text: "Calculated from " + String(t.paths.length) + (t.paths.length === 1 ? " value" : " values") });
      tip.createDiv({ cls: "datavars-tooltip-action", text: MOD_KEY + "+click to edit inputs" });
    } else {
      const group = note !== null && Boolean(note.data) && notEditableReason(expr, note, line) === "group";
      tip.createDiv({ cls: "datavars-tooltip-note", text: group ? "Group of values" : "Calculated value" });
    }
  });
}

/** A small styled tooltip (native title tooltips can't do bold). */
function attachTooltip(el: HTMLElement, build: (tip: HTMLElement) => void): void {
  let tip: HTMLElement | null = null;
  // Also hide if the element is re-rendered or removed while hovered (mouseleave wouldn't fire then).
  const onMove = (e: MouseEvent): void => {
    if (!el.isConnected || !el.contains(e.target as Node | null)) hide();
  };
  const hide = (): void => {
    if (tip) {
      tip.remove();
      tip = null;
    }
    activeDocument.removeEventListener("mousemove", onMove, true);
  };
  el.addEventListener("mouseenter", () => {
    hide();
    activeDocument.addEventListener("mousemove", onMove, true);
    const t = activeDocument.body.createDiv({ cls: "datavars-tooltip" });
    tip = t;
    build(t);
    const r = el.getBoundingClientRect();
    const b = t.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left + r.width / 2 - b.width / 2, window.innerWidth - b.width - 4));
    const top = r.bottom + 6 + b.height > window.innerHeight ? r.top - b.height - 6 : r.bottom + 6;
    t.setCssProps({ "--datavars-tip-left": String(left) + "px", "--datavars-tip-top": String(top) + "px" });
  });
  el.addEventListener("mouseleave", hide);
  el.addEventListener("mousedown", hide);
}

const isEditClick = (e: MouseEvent): boolean => e.button === 0 && (Platform.isMacOS ? e.metaKey : e.ctrlKey);

/** Ctrl/Cmd+click a value to edit it. A plain click is left to the editor (shows {{...}}). */
function attachEditHandlers(span: HTMLElement, plugin: DataVarsPlugin, filePath: string, expr: string, note: NoteContext | null, line: number): void {
  span.addEventListener("mousedown", (e) => {
    if (!isEditClick(e)) return;
    e.preventDefault();
    e.stopPropagation();
  });
  span.addEventListener("click", (e) => {
    if (!isEditClick(e)) return;
    e.preventDefault();
    e.stopPropagation();
    // Open once the click is over, so no half-finished mouse gesture is left with the editor.
    // Only when there's something to edit (not for {{items.length}}, groups, constants).
    if (editTargets(expr, note, line).paths.length) {
      window.setTimeout(() => new EditValuesModal(plugin, filePath, expr, line).open(), 0);
    }
  });
}

class ValueWidget extends WidgetType {
  constructor(
    readonly out: EvalResult,
    readonly expr: string,
    readonly plugin: DataVarsPlugin,
    readonly filePath: string,
    readonly note: NoteContext,
    readonly line: number,
  ) {
    super();
  }

  eq(o: ValueWidget): boolean {
    return o.expr === this.expr && o.out.value === this.out.value && o.out.error === this.out.error &&
      o.filePath === this.filePath && o.note === this.note && o.line === this.line;
  }

  toDOM(): HTMLElement {
    const s = createSpan();
    fillSpan(s, this.out, this.expr, this.note, this.line);
    attachEditHandlers(s, this.plugin, this.filePath, this.expr, this.note, this.line);
    return s;
  }

  // Ctrl/Cmd+click goes to our handler; a plain click goes to the editor (shows {{...}}).
  ignoreEvent(e: Event): boolean {
    return (e.type === "mousedown" || e.type === "click") && e instanceof MouseEvent && isEditClick(e);
  }
}

function errorBox(el: HTMLElement, title: string, msg: string): void {
  const box = el.createDiv({ cls: "datavars-block-error" });
  box.createEl("strong", { text: title });
  box.createEl("pre", { text: msg });
}

// ---- writing data ---------------------------------------------------------------------

/** Write values into the JSON data file in one save (creating the file if needed), keeping the rest intact. */
async function writeDataValues(app: App, dataFile: string, entries: [string, unknown][]): Promise<void> {
  const write = (text: string): string => {
    const obj = (text.trim() ? JSON.parse(text) : {}) as Json;
    for (const [path, value] of entries) setPath(obj, path, value);
    return formatJson(obj) + "\n";
  };
  const f = app.vault.getAbstractFileByPath(normalizePath(dataFile));
  if (f instanceof TFile) await app.vault.process(f, write);
  else await app.vault.create(normalizePath(dataFile), write(""));
}

async function readJson(app: App, dataFile: string): Promise<Json> {
  const f = app.vault.getAbstractFileByPath(normalizePath(dataFile));
  return f instanceof TFile ? (JSON.parse(await app.vault.read(f)) as Json) : null;
}

// ---- edit window ----------------------------------------------------------------------

interface EditField {
  path: string;
  current: unknown;
  input: string;
  text?: TextComponent;
  was?: HTMLElement;
}

/**
 * Ctrl+click window. A data value: edit it. A calculated value: edit the data values it's
 * calculated from, with a live preview of the result.
 */
class EditValuesModal extends Modal {
  private saveBtn: ButtonComponent | null = null;

  constructor(readonly plugin: DataVarsPlugin, readonly filePath: string, readonly expr: string, readonly line: number) {
    super(plugin.app);
  }

  onOpen(): void {
    void this.build();
  }

  private async build(): Promise<void> {
    const { contentEl } = this;
    const res = await this.plugin.getData(this.filePath);
    if (!res || !res.data || !res.dataFile) {
      this.close();
      return;
    }
    const dataFile = res.dataFile;
    const targets = editTargets(this.expr, res, this.line);
    this.setTitle(targets.direct ? "Edit value" : "Edit inputs");

    const closeOnly = (msg: string): void => {
      contentEl.createEl("p", { text: msg });
      new Setting(contentEl).addButton((b) => b.setButtonText("Close").setCta().onClick(() => this.close()));
    };
    if (!targets.paths.length) {
      closeOnly("Nothing to edit here.");
      return;
    }

    // Current values from the file itself, in case it changed since the note was rendered.
    let data: Json;
    try {
      data = await readJson(this.app, dataFile);
    } catch (e) {
      closeOnly("Can't read " + dataFile + ": " + errorText(e));
      return;
    }
    const fields: EditField[] = targets.paths
      .map((path) => ({ path, current: getPath(data, path), input: "" }))
      .filter((f) => f.current !== undefined && isPlain(f.current));
    if (!fields.length) {
      closeOnly("These values are no longer in " + dataFile + ".");
      return;
    }
    const before = evalExpr(this.expr, res.scopeAt(this.line));

    if (!targets.direct) contentEl.createDiv({ cls: "datavars-edit-source", text: "{{" + this.expr + "}}" });

    const parse = (f: EditField): unknown => (typeof f.current === "string" ? f.input : parseValue(f.input));
    const fieldError = (f: EditField): string | null => {
      if (f.input.trim() === "") return "enter a value";
      const v = parse(f);
      if (typeof f.current === "number" && typeof v !== "number") return "must be a number";
      if (typeof f.current === "boolean" && typeof v !== "boolean") return "must be true or false";
      return null;
    };

    const list = contentEl.createDiv({ cls: "datavars-edit-fields" });
    for (const f of fields) {
      f.input = typeof f.current === "string" ? f.current : JSON.stringify(f.current);
      const s = new Setting(list).setName(f.path);
      s.nameEl.addClass("datavars-edit-name");
      const item = listItemName(data, f.path).replace(/^ · /, "");
      if (item) s.setDesc(item);
      s.addText((t) => {
        f.text = t;
        t.setValue(f.input).onChange((v) => {
          f.input = v;
          update();
        });
        t.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            void save();
          }
        });
      });
      // "3 →" before the input, shown only once the value has changed.
      f.was = createSpan({ cls: "datavars-edit-was", text: formatValue(f.current) + " →" });
      s.controlEl.prepend(f.was);
    }

    const result = targets.direct ? null : contentEl.createDiv({ cls: "datavars-edit-result" });
    const errorLine = contentEl.createDiv({ cls: "datavars-edit-error datavars-var-error" });

    const update = (): { errors: { path: string; msg: string }[]; changed: EditField[] } => {
      const errors: { path: string; msg: string }[] = [];
      for (const f of fields) {
        const msg = fieldError(f);
        if (msg !== null) errors.push({ path: f.path, msg });
        f.text?.inputEl.toggleClass("datavars-input-error", msg !== null);
      }
      const changed = fields.filter((f) => fieldError(f) === null && parse(f) !== f.current);
      fields.forEach((f) => f.was?.toggleClass("is-visible", changed.includes(f)));
      if (result) {
        const overrides: Record<string, unknown> = {};
        fields.forEach((f) => {
          if (fieldError(f) === null) overrides[f.path] = parse(f);
        });
        const r = evalTracked(this.expr, res, this.line, overrides);
        const now = r.error !== undefined ? "error" : formatValue(r.raw);
        result.setText("Result: " + (before.value !== undefined && before.value !== now ? before.value + " → " + now : now));
      }
      errorLine.setText(errors.length ? errors[0].path + ": " + errors[0].msg : "");
      this.saveBtn?.setDisabled(errors.length > 0 || !changed.length);
      return { errors, changed };
    };
    const save = async (): Promise<void> => {
      const { errors, changed } = update();
      if (errors.length || !changed.length) return;
      try {
        await writeDataValues(this.app, dataFile, changed.map((f): [string, unknown] => [f.path, parse(f)]));
      } catch (e) {
        errorLine.setText("Couldn't write " + dataFile + ": " + errorText(e));
        return;
      }
      new Notice(changed.length === 1 ? changed[0].path + " = " + formatValue(parse(changed[0])) : "Updated " + String(changed.length) + " values in " + dataFile);
      this.close();
    };

    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => {
        this.saveBtn = b;
        b.setButtonText("Save").setCta().onClick(() => void save());
      });
    update();
    window.setTimeout(() => {
      fields[0].text?.inputEl.focus();
      fields[0].text?.inputEl.select();
    }, 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

// ---- autocomplete and "Add value" ---------------------------------------------------

type SuggestItem =
  | { kind: "name"; insert: string; label: string; detail: string; tag?: string }
  | { kind: "add"; query: string };

/** A suggestion for a name; a group (not a list) continues with "." so its fields come up next. */
function nameItem(path: string, value: unknown): SuggestItem {
  const group = isObject(value) && !Array.isArray(value);
  return { kind: "name", insert: group ? path + "." : path, label: path, detail: summarize(value) };
}

/**
 * Suggestions for the name being typed (`fc` from formulaContext), shared by the editor and the
 * form fields. `functions`: include built-in functions and Math (off for plain data paths).
 * `create`: add "Add to the data" for a name that doesn't exist yet.
 */
function suggestNames(res: NoteContext, scope: Scope, fc: FormulaContext, { functions = true, create = false } = {}): SuggestItem[] {
  const part = fc.part.toLowerCase();
  const rank = (names: string[]): string[] => [
    ...names.filter((k) => k.toLowerCase().startsWith(part)),
    ...names.filter((k) => !k.toLowerCase().startsWith(part) && k.toLowerCase().includes(part)),
  ];
  const out: SuggestItem[] = [];
  if (fc.base) {
    let obj: unknown;
    try {
      obj = runFormula(fc.base, scope);
    } catch {
      obj = undefined;
    }
    if (obj === Math) {
      const math = Math as unknown as Record<string, unknown>;
      if (functions) {
        for (const k of rank(Object.getOwnPropertyNames(Math))) {
          out.push({ kind: "name", insert: "Math." + k, label: "Math." + k, detail: typeof math[k] === "function" ? "function" : formatValue(math[k]) });
        }
      }
    } else if (isObject(obj)) {
      for (const k of rank(Object.keys(obj))) out.push(nameItem(fc.base + "." + k, obj[k]));
    }
  } else {
    const defined = functions ? Object.keys(res.versions).filter((n) => Object.prototype.hasOwnProperty.call(scope, n)) : [];
    const data = isObject(res.data) ? res.data : null;
    const dataKeys = data ? Object.keys(data).filter((k) => !defined.includes(k)) : [];
    for (const k of rank(defined)) out.push({ ...nameItem(k, scope[k]), tag: "define" } as SuggestItem);
    for (const k of rank(dataKeys)) out.push(nameItem(k, data ? data[k] : undefined));
    if (functions && fc.part) {
      for (const k of rank(Object.keys(HELPERS))) out.push({ kind: "name", insert: k + "(", label: k + "( )", detail: "function" });
      if ("math".startsWith(part)) out.push({ kind: "name", insert: "Math.", label: "Math.", detail: "math functions" });
    }
  }
  if (create) {
    let exists = false;
    if (fc.token && !fc.token.endsWith(".")) {
      try {
        exists = runFormula(fc.token, scope) !== undefined;
      } catch {
        exists = false;
      }
    }
    if (!exists && res.dataFile && (fc.token === "" || PATH_RE.test(fc.token))) out.push({ kind: "add", query: fc.token });
  }
  return out;
}

/** How a suggestion looks, the same in the editor and in form fields. */
function renderSuggestionItem(item: SuggestItem, el: HTMLElement): void {
  el.addClass("datavars-suggest");
  if (item.kind === "add") {
    el.createSpan({ cls: "datavars-suggest-create", text: item.query ? "+ Add “" + item.query + "” to the data" : "+ Add a value to the data" });
    return;
  }
  const name = el.createSpan({ cls: "datavars-suggest-name", text: item.label });
  if (item.tag) name.createSpan({ cls: "datavars-suggest-tag", text: item.tag });
  el.createSpan({ cls: "datavars-suggest-value", text: item.detail });
}

/**
 * Autocomplete in a form field (the Add value window's path),
 * using the same suggestions as the editor. `context()` returns the note and scope.
 */
class FormulaInputSuggest extends AbstractInputSuggest<SuggestItem> {
  private fc: FormulaContext | null = null;

  constructor(
    app: App,
    readonly field: HTMLInputElement,
    readonly context: () => { res: NoteContext | null; scope: Scope },
    readonly options: { functions?: boolean; create?: boolean },
  ) {
    super(app, field);
  }

  getSuggestions(query: string): SuggestItem[] {
    const { res, scope } = this.context();
    if (!res) return [];
    const caret = this.field.selectionStart ?? query.length;
    // Reuse the editor's formula reading by treating the field as the inside of {{ }}.
    const fc = formulaContext("{{" + query, caret + 2);
    if (!fc || fc.arrowParam) return [];
    this.fc = fc;
    return suggestNames(res, scope, fc, this.options);
  }

  renderSuggestion(item: SuggestItem, el: HTMLElement): void {
    renderSuggestionItem(item, el);
  }

  selectSuggestion(item: SuggestItem): void {
    if (item.kind !== "name" || !this.fc) return;
    const value = this.field.value;
    const start = this.fc.tokenStart - 2;
    const end = this.field.selectionStart ?? value.length;
    this.setValue(value.slice(0, start) + item.insert + value.slice(end));
    const caret = start + item.insert.length;
    this.field.setSelectionRange(caret, caret);
    // Let the form see the change (validation); a group's fields come up next.
    this.field.dispatchEvent(new Event("input"));
    if (!item.insert.endsWith(".")) this.close();
  }
}

/**
 * Autocomplete inside {{ formulas }}: for the name or path being typed at the cursor, suggest
 * defines in effect here, the data's names and fields, built-in functions and Math. For a
 * name that doesn't exist yet, offer to add it to the data.
 */
class ValueSuggest extends EditorSuggest<SuggestItem> {
  private fc: FormulaContext | null = null;

  constructor(readonly plugin: DataVarsPlugin) {
    super(plugin.app);
    this.limit = 50;
  }

  onTrigger(cursor: EditorPosition, editor: Editor, file: TFile | null): EditorSuggestTriggerInfo | null {
    if (!file) return null;
    const fc = formulaContext(editor.getLine(cursor.line), cursor.ch);
    // Inside a formula, wait for a first letter (no list after every operator); right after {{ show everything.
    if (!fc || fc.arrowParam || (fc.token === "" && !fc.wholeFormula)) return null;
    this.fc = fc;
    return { start: { line: cursor.line, ch: fc.tokenStart }, end: cursor, query: fc.token };
  }

  async getSuggestions(ctx: EditorSuggestContext): Promise<SuggestItem[]> {
    const res = await this.plugin.getData(ctx.file.path);
    if (!res || !this.fc) return [];
    return suggestNames(res, res.scopeAt(ctx.start.line), this.fc, { create: true });
  }

  renderSuggestion(item: SuggestItem, el: HTMLElement): void {
    renderSuggestionItem(item, el);
  }

  selectSuggestion(item: SuggestItem): void {
    const ctx = this.context;
    const fc = this.fc;
    if (!ctx || !fc) return;
    const { editor, start, end, file } = ctx;
    this.close();
    // A whole new {{value}} typed without its closing braces gets them; inside a longer formula, only the name changes.
    const closing = fc.wholeFormula && !fc.closed;
    if (item.kind === "name") {
      const keepGoing = item.insert.endsWith("(") || item.insert.endsWith(".");
      const text = item.insert + (closing && !keepGoing ? "}}" : "");
      editor.replaceRange(text, start, end);
      editor.setCursor({ line: start.line, ch: start.ch + text.length });
    } else {
      // Open after the key or click that picked this is done with.
      const opts: AddValueOptions = { editor, file, from: start, to: end, query: item.query, closing };
      window.setTimeout(() => new AddValueModal(this.plugin, opts).open(), 0);
    }
  }
}

interface AddValueOptions {
  editor: Editor;
  file: TFile;
  from: EditorPosition;
  to: EditorPosition;
  query: string;
  closing: boolean;
}

/** Form: data path and value. Writes the value to the data file and puts the path at the cursor. */
class AddValueModal extends Modal {
  private res: NoteContext | null = null;
  private dataFile: string | null = null;
  private data: Json = {};
  private pathInput: TextComponent | null = null;
  private valueInput: TextComponent | null = null;
  private pathSuggest: FormulaInputSuggest | null = null;
  private status: HTMLElement | null = null;
  private createBtn: ButtonComponent | null = null;

  constructor(readonly plugin: DataVarsPlugin, readonly opts: AddValueOptions) {
    super(plugin.app);
  }

  onOpen(): void {
    void this.build();
  }

  private async build(): Promise<void> {
    const { contentEl } = this;
    const res = await this.plugin.getData(this.opts.file.path);
    this.res = res;
    this.dataFile = res ? res.dataFile : null;
    const dataFile = this.dataFile;
    if (!dataFile) {
      contentEl.createEl("p", { text: "This note has no data file. Add 'data: path/to/file.json' to its frontmatter." });
      return;
    }
    try {
      this.data = (await readJson(this.app, dataFile)) ?? {};
    } catch (e) {
      contentEl.createEl("p", { cls: "datavars-var-error", text: "Can't read " + dataFile + ": " + errorText(e) });
      return;
    }

    this.setTitle("Add value");
    let path = this.opts.query;
    let value = "";
    new Setting(contentEl).setName("Path").setDesc("Where it goes in " + dataFile + ", for example pricing.base_price.")
      .addText((t) => {
        this.pathInput = t;
        t.setPlaceholder("pricing.base_price").setValue(path).onChange((v) => {
          path = v.trim();
          this.validate(path, value);
        });
        this.pathSuggest = new FormulaInputSuggest(this.app, t.inputEl, () => ({ res: this.res, scope: this.res ? this.res.base : {} }), { functions: false });
      });
    new Setting(contentEl).setName("Value").setDesc("A number, true/false, text, or JSON like [1, 2].")
      .addText((t) => {
        this.valueInput = t;
        t.setPlaceholder("4").onChange((v) => {
          value = v;
          this.validate(path, value);
        });
      });
    this.status = contentEl.createDiv({ cls: "datavars-create-status" });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => {
        this.createBtn = b;
        b.setButtonText("Add").setCta().onClick(() => void this.submit(path, value));
      });
    contentEl.addEventListener("keydown", (e) => {
      // Enter picks a suggestion while the list is open; otherwise it submits.
      if (e.key === "Enter" && !e.isComposing && !activeDocument.querySelector(".suggestion-container")) {
        e.preventDefault();
        void this.submit(path, value);
      }
    });
    this.validate(path, value);
    (path ? this.valueInput : this.pathInput)?.inputEl.focus();
  }

  /** Returns an error message, or null when the form can be submitted. */
  private validate(path: string, value: string): string | null {
    let error: string | null = null;
    let info = "";
    const existing = path && PATH_RE.test(path) ? getPath(this.data, path) : undefined;
    const writeError = PATH_RE.test(path) ? pathWriteError(this.data, path) : null;
    if (!PATH_RE.test(path)) error = "Path looks like group.key, for example pricing.base_price.";
    else if (existing !== undefined) info = path + " already exists (" + summarize(existing) + "). Add inserts it; Value is ignored.";
    else if (writeError) error = "Can't use " + path + ": " + writeError + ".";
    else if (value.trim() === "") error = "Enter a value.";
    else info = "Adds " + path + " = " + formatValue(parseValue(value)) + " to " + String(this.dataFile) + ".";
    this.valueInput?.setDisabled(existing !== undefined);
    if (this.status) {
      this.status.setText(error ?? info);
      this.status.toggleClass("datavars-var-error", error !== null);
    }
    this.createBtn?.setDisabled(error !== null);
    return error;
  }

  private async submit(path: string, value: string): Promise<void> {
    if (this.validate(path, value) || !this.dataFile) return;
    const { editor, from, to, closing } = this.opts;
    try {
      if (getPath(this.data, path) === undefined) await writeDataValues(this.app, this.dataFile, [[path, parseValue(value)]]);
    } catch (e) {
      this.status?.setText("Couldn't write " + this.dataFile + ": " + errorText(e));
      this.status?.addClass("datavars-var-error");
      return;
    }
    const text = path + (closing ? "}}" : "");
    editor.replaceRange(text, from, to);
    editor.setCursor({ line: from.line, ch: from.ch + text.length });
    new Notice("Added " + path + " to " + this.dataFile);
    this.close();
  }

  onClose(): void {
    // A suggestion list left open would keep capturing keys after the window is gone.
    this.pathSuggest?.close();
    this.contentEl.empty();
  }
}

// ---- checker results ----------------------------------------------------------------

class CheckResultsModal extends Modal {
  constructor(app: App, readonly file: TFile, readonly problems: Problem[], readonly editor: Editor) {
    super(app);
  }

  onOpen(): void {
    const errors = this.problems.filter((p) => p.severity === "error").length;
    const warnings = this.problems.length - errors;
    this.setTitle("Check: " + this.file.basename);
    if (!this.problems.length) {
      this.contentEl.createEl("p", { text: "No problems found." });
      return;
    }
    const parts: string[] = [];
    if (errors) parts.push(String(errors) + (errors === 1 ? " error" : " errors"));
    if (warnings) parts.push(String(warnings) + (warnings === 1 ? " warning" : " warnings"));
    this.contentEl.createEl("p", { cls: "datavars-check-summary", text: parts.join(", ") });
    const list = this.contentEl.createDiv({ cls: "datavars-check-list" });
    for (const p of this.problems) {
      const row = list.createDiv({ cls: "datavars-check-row is-" + p.severity });
      row.createSpan({ cls: "datavars-check-line", text: "Line " + String(p.line) });
      row.createSpan({ cls: "datavars-check-message", text: p.message });
      row.addEventListener("click", () => {
        this.close();
        const pos = { line: p.line - 1, ch: 0 };
        this.editor.setCursor(pos);
        this.editor.scrollIntoView({ from: pos, to: pos }, true);
        this.editor.focus();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

// ---- Live Preview -----------------------------------------------------------------------

/** Live Preview: show values in place of {{...}} unless the cursor is on them. */
function livePreviewExtension(plugin: DataVarsPlugin): ViewPlugin<{ decorations: DecorationSet; update(u: ViewUpdate): void }> {
  const build = (view: EditorView): DecorationSet => {
    const builder = new RangeSetBuilder<Decoration>();
    if (!view.state.field(editorLivePreviewField, false)) return builder.finish();
    const info = view.state.field(editorInfoField, false);
    const file = info ? info.file : null;
    if (!file) return builder.finish();
    const res = plugin.getDataSync(file.path);
    if (!res) return builder.finish();

    const tree = syntaxTree(view.state);
    const sel = view.state.selection.ranges;
    for (const { from, to } of view.visibleRanges) {
      const text = view.state.doc.sliceString(from, to);
      VAR_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = VAR_RE.exec(text))) {
        const start = from + m.index;
        const end = start + m[0].length;
        if (sel.some((r) => r.from <= end && r.to >= start)) continue;
        let names = "";
        for (let n: { name: string; parent: unknown } | null = tree.resolveInner(start + 2, 1); n; n = n.parent as typeof n) names += n.name + " ";
        if (SKIP_NODE.test(names)) continue;
        const line = view.state.doc.lineAt(start).number - 1;
        const out: EvalResult = res.dataError ? { error: res.dataError } : evalExpr(m[1], res.scopeAt(line));
        builder.add(start, end, Decoration.replace({ widget: new ValueWidget(out, m[1], plugin, file.path, res, line) }));
      }
    }
    return builder.finish();
  };

  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = build(view);
    }

    update(u: ViewUpdate): void {
      if (u.docChanged || u.viewportChanged || u.selectionSet ||
          u.transactions.some((t) => t.effects.some((e) => e.is(refreshEffect)))) {
        this.decorations = build(u.view);
      }
    }
  }, { decorations: (v) => v.decorations });
}

/** The CodeMirror view behind an Obsidian editor (not in Obsidian's public types). */
function editorView(view: MarkdownView): EditorView | null {
  const editor = view.editor as unknown as { cm?: EditorView } | undefined;
  return editor && editor.cm ? editor.cm : null;
}

// ---- plugin -------------------------------------------------------------------------

interface CacheEntry {
  done: boolean;
  promise: Promise<LoadedNote | null>;
  result: LoadedNote | null;
}

export default class DataVarsPlugin extends Plugin {
  declare settings: DataVarsSettings;
  cache = new Map<string, CacheEntry>(); // note path -> loaded data
  private live = new Set<{ run: () => Promise<void> }>(); // rendered blocks, re-run when data changes

  async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<DataVarsSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };

    this.addSettingTab(new DataVarsSettingTab(this.app, this));
    this.registerEditorSuggest(new ValueSuggest(this));

    this.addCommand({
      id: "check-note",
      name: "Check this note",
      editorCallback: (editor, ctx) => {
        if (ctx.file) void this.checkAndShow(editor, ctx.file);
      },
    });

    // Reading view: replace {{...}} in rendered text.
    this.registerMarkdownPostProcessor(async (el, ctx) => {
      if (!el.textContent || !el.textContent.includes("{{")) return;
      const res = await this.getData(ctx.sourcePath);
      const info = ctx.getSectionInfo(el);
      if (res) this.replaceInDom(el, res, ctx.sourcePath, info ? info.lineStart : Infinity);
    });

    // ```define: hidden (default) or one line of names and values. Errors always show.
    this.registerMarkdownCodeBlockProcessor("define", (_source, el, ctx) =>
      this.liveBlock(el, ctx, (_child, res) => {
        this.renderDefine(el, ctx, res);
        return Promise.resolve();
      }));

    // ```each: repeat markdown for every item of a list.
    this.registerMarkdownCodeBlockProcessor("each", (source, el, ctx) =>
      this.liveBlock(el, ctx, async (child, res) => {
        if (!res || res.dataError) {
          errorBox(el, "each: error", (res && res.dataError) || "No data");
          return;
        }
        const info = ctx.getSectionInfo(el);
        let md: string;
        try {
          md = expandEach(source, res.scopeAt(info ? info.lineStart : Infinity));
        } catch (e) {
          errorBox(el, "each: error", errorText(e));
          return;
        }
        await MarkdownRenderer.render(this.app, md, el.createDiv({ cls: "datavars-each" }), ctx.sourcePath, child);
      }));

    // Live Preview: show values in place of {{...}} unless the cursor is on it.
    this.registerEditorExtension(livePreviewExtension(this));

    // Recompute when a note or its data file changes.
    this.registerEvent(this.app.vault.on("modify", (file) => {
      let changed = false;
      for (const [path, entry] of this.cache) {
        if (path === file.path || (entry.result && entry.result.dataPath === file.path)) {
          this.cache.delete(path);
          changed = true;
        }
      }
      if (changed) this.refreshAll();
    }));
  }

  private renderDefine(el: HTMLElement, ctx: MarkdownPostProcessorContext, res: LoadedNote | null): void {
    el.removeClass("datavars-hidden");
    markReadingSection(el, false);
    if (!res) return;
    const info = ctx.getSectionInfo(el);
    const statements = res.defineStatements.filter((s) => (info ? s.block === info.lineStart : true));
    const errors = statements.filter((s) => s.error);
    if (errors.length && !res.dataError) {
      errorBox(el, "define: error", errors.map((s) => "Line " + String(s.line + 1) + ": " + String(s.error)).join("\n"));
      return;
    }
    if (!this.settings.showDefines) {
      // Reading view hides the whole section. The editor keeps a thin line instead:
      // a block the editor can't measure (display: none) breaks clicking and typing there.
      el.addClass("datavars-hidden");
      markReadingSection(el, true);
      const collapsed = el.createDiv({ cls: "datavars-define-collapsed" });
      attachTooltip(collapsed, (tip) => {
        tip.createDiv({ cls: "datavars-tooltip-note", text: "Define block (hidden)" });
        tip.createDiv({ cls: "datavars-tooltip-action", text: "Click to show define blocks" });
      });
      collapsed.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      collapsed.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.setShowDefines(true);
      });
      return;
    }
    // One compact line: a "define" badge, then name = value pairs.
    const line = el.createDiv({ cls: "datavars-define" });
    const badge = line.createSpan({ cls: "datavars-define-badge", text: "define" });
    attachTooltip(badge, (tip) => tip.createDiv({ cls: "datavars-tooltip-action", text: MOD_KEY + "+click to hide define blocks" }));
    for (const s of statements) {
      if (!s.name) continue;
      const name = s.name;
      const v = res.versions[name]?.find((x) => x.line === s.line);
      const pair = line.createSpan({ cls: "datavars-define-pair" });
      pair.createSpan({ cls: "datavars-define-name", text: name });
      pair.createSpan({ cls: "datavars-define-eq", text: " = " });
      pair.createSpan({ cls: "datavars-define-value", text: v && v.value !== undefined ? summarize(v.value) : "" });
      attachTooltip(pair, (tip) => {
        tip.createDiv({ cls: "datavars-tooltip-source", text: name + " = " + String(s.formula) });
        tip.createDiv({ cls: "datavars-tooltip-action", text: MOD_KEY + "+click to hide define blocks" });
      });
    }
    // Ctrl/Cmd+click anywhere on the line hides define blocks (a plain click edits, as usual).
    line.addEventListener("mousedown", (e) => {
      if (isEditClick(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    line.addEventListener("click", (e) => {
      if (!isEditClick(e)) return;
      e.preventDefault();
      e.stopPropagation();
      void this.setShowDefines(false);
    });
  }

  async setShowDefines(value: boolean): Promise<void> {
    this.settings.showDefines = value;
    await this.saveData(this.settings);
    this.refreshAll();
  }

  private async checkAndShow(editor: Editor, file: TFile): Promise<void> {
    const { problems } = await checkNote(editor.getValue(), {
      readFile: (p) => this.readVaultFile(p),
      defaultDataFile: this.settings.dataFile || null,
    });
    new CheckResultsModal(this.app, file, problems, editor).open();
  }

  /** Render a code block now, and again whenever its note's data changes. */
  private liveBlock(el: HTMLElement, ctx: MarkdownPostProcessorContext, render: (child: MarkdownRenderChild, res: LoadedNote | null) => Promise<void>): Promise<void> {
    const child = new MarkdownRenderChild(el);
    let generation = 0;
    const entry = {
      // Load first, then clear and draw in one go. If a newer redraw started while this one
      // was loading, this one stops, so overlapping redraws can't both add their output.
      run: async (): Promise<void> => {
        const mine = ++generation;
        const res = await this.getData(ctx.sourcePath);
        if (mine !== generation) return;
        el.empty();
        await render(child, res);
      },
    };
    child.onunload = () => {
      this.live.delete(entry);
    };
    ctx.addChild(child);
    this.live.add(entry);
    return entry.run();
  }

  getData(path: string): Promise<LoadedNote | null> {
    const existing = this.cache.get(path);
    if (existing) return existing.promise;
    const entry: CacheEntry = { done: false, result: null, promise: Promise.resolve(null) };
    entry.promise = this.loadNote(path).then((r) => {
      entry.result = r;
      entry.done = true;
      return r;
    });
    this.cache.set(path, entry);
    return entry.promise;
  }

  getDataSync(path: string): LoadedNote | null {
    const entry = this.cache.get(path);
    if (entry && entry.done) return entry.result;
    if (!entry) void this.getData(path).then(() => this.refreshAll());
    return null;
  }

  /** Read a vault file's text, or null if it doesn't exist. */
  private async readVaultFile(p: string): Promise<string | null> {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(p));
    return f instanceof TFile ? this.app.vault.read(f) : null;
  }

  private async loadNote(path: string): Promise<LoadedNote | null> {
    const note = this.app.vault.getAbstractFileByPath(path);
    if (!(note instanceof TFile)) return null;
    const text = await this.app.vault.read(note);
    const res = await loadNoteData(text, (p) => this.readVaultFile(p), this.settings.dataFile || null);
    return { ...res, dataPath: res.dataFile ? normalizePath(res.dataFile) : null };
  }

  private replaceInDom(el: HTMLElement, res: LoadedNote, sourcePath: string, line: number): void {
    const walker = activeDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.instanceOf(Text) && n.data.includes("{{") && !(n.parentElement && n.parentElement.closest(SKIP_DOM))) nodes.push(n);
    }
    for (const node of nodes) {
      const text = node.data;
      const frag = activeDocument.createDocumentFragment();
      let last = 0;
      VAR_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = VAR_RE.exec(text))) {
        frag.appendChild(activeDocument.createTextNode(text.slice(last, m.index)));
        const span = createSpan();
        const out: EvalResult = res.dataError ? { error: res.dataError } : evalExpr(m[1], res.scopeAt(line));
        fillSpan(span, out, m[1], res, line);
        attachEditHandlers(span, this, sourcePath, m[1], res, line);
        frag.appendChild(span);
        last = m.index + m[0].length;
      }
      frag.appendChild(activeDocument.createTextNode(text.slice(last)));
      node.parentNode?.replaceChild(frag, node);
    }
  }

  refreshAll(): void {
    this.app.workspace.getLeavesOfType("markdown").forEach((leaf) => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) return;
      if (view.getMode() === "preview") view.previewMode.rerender(true);
      editorView(view)?.dispatch({ effects: refreshEffect.of(null) });
    });
    for (const entry of this.live) void entry.run();
  }
}

/**
 * In Reading view, hide (or show again) the whole section around a hidden define block,
 * so it leaves no gap. Only Reading view sections are touched; the editor is left alone.
 */
function markReadingSection(el: HTMLElement, hidden: boolean): void {
  window.requestAnimationFrame(() => {
    const section = el.parentElement;
    if (section && section.hasClass("el-pre")) section.toggleClass("datavars-hidden-section", hidden);
  });
}
