/*
 * Data Vars: live values from a JSON data file in your notes.
 * See README.md for usage. Reading notes is done by core.js and formula.js,
 * which the command-line checker shares.
 */
import { Plugin, PluginSettingTab, Setting, Notice, Modal, Platform, EditorSuggest, MarkdownView, MarkdownRenderer,
  MarkdownRenderChild, TFile, normalizePath, editorInfoField, editorLivePreviewField } from "obsidian";
import { ViewPlugin, Decoration, WidgetType } from "@codemirror/view";
import { StateEffect, RangeSetBuilder } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  VAR_RE, PATH_RE, isPlain, getPath, parseValue, formatJson, setPath, pathWriteError, loadNoteData,
  formatValue, summarize, evalExpr, expandEach, notEditableReason, evalTracked, editTargets, listItemName,
  checkNote, runFormula,
} from "./core.js";

const DEFAULT_SETTINGS = { dataFile: "", showDefines: false };
const SKIP_DOM = "code, pre, .math, mjx-container, .datavars-var";
const SKIP_NODE = /code|math|frontmatter|comment/i;
const MOD_KEY = Platform.isMacOS ? "Cmd" : "Ctrl";
const refreshEffect = StateEffect.define();

// ---- settings -------------------------------------------------------------------

class DataVarsSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName("Default data file")
      .setDesc("JSON file for notes that don't name one with 'data:' in their frontmatter. Path from the vault root, for example data/balance.json.")
      .addText((t) => t.setPlaceholder("data/balance.json").setValue(this.plugin.settings.dataFile).onChange(async (v) => {
        this.plugin.settings.dataFile = v.trim();
        await this.plugin.saveData(this.plugin.settings);
        this.plugin.cache.clear();
        this.plugin.refreshAll();
      }));
    new Setting(this.containerEl)
      .setName("Show define blocks")
      .setDesc("Show each define block as a short list of its names and values. When off, define blocks are hidden in Reading view and Live Preview; move the cursor into one with the arrow keys, or use Source mode, to edit it. Blocks with errors always show.")
      .addToggle((t) => t.setValue(this.plugin.settings.showDefines).onChange(async (v) => {
        this.plugin.settings.showDefines = v;
        await this.plugin.saveData(this.plugin.settings);
        this.plugin.refreshAll();
      }));
  }
}

// ---- values in the text -----------------------------------------------------------

/** Render a value span. `note` is the note's loaded context, `line` where the value is (used on hover). */
function fillSpan(span, out, expr, note, line) {
  span.className = out.error ? "datavars-var datavars-var-error" : "datavars-var";
  span.textContent = out.error ? "{{" + expr + "}}" : out.value;
  attachTooltip(span, (tip) => {
    if (out.error) {
      tip.createDiv({ cls: "datavars-var-error", text: "Error: " + out.error });
      return;
    }
    tip.createDiv({ cls: "datavars-tooltip-source", text: "{{" + expr + "}}" });
    const t = editTargets(expr, note, line);
    if (t.direct) {
      tip.createDiv({ cls: "datavars-tooltip-action", text: MOD_KEY + "+click to edit value" });
    } else if (t.paths.length) {
      tip.createDiv({ cls: "datavars-tooltip-note", text: "Calculated from " + t.paths.length + (t.paths.length === 1 ? " value" : " values") });
      tip.createDiv({ cls: "datavars-tooltip-action", text: MOD_KEY + "+click to edit inputs" });
    } else {
      const group = note && note.data && notEditableReason(expr, note, line) === "group";
      tip.createDiv({ cls: "datavars-tooltip-note", text: group ? "Group of values" : "Calculated value" });
    }
  });
}

/** A small styled tooltip (native title tooltips can't do bold). */
function attachTooltip(span, build) {
  let tip = null;
  // Also hide if the value is re-rendered or removed while hovered (mouseleave wouldn't fire then).
  const onMove = (e) => {
    if (!span.isConnected || !(e.target instanceof Node) || !span.contains(e.target)) hide();
  };
  const hide = () => {
    if (tip) {
      tip.remove();
      tip = null;
    }
    activeDocument.removeEventListener("mousemove", onMove, true);
  };
  span.addEventListener("mouseenter", () => {
    hide();
    activeDocument.addEventListener("mousemove", onMove, true);
    tip = activeDocument.body.createDiv({ cls: "datavars-tooltip" });
    build(tip);
    const r = span.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left + r.width / 2 - t.width / 2, window.innerWidth - t.width - 4));
    const top = r.bottom + 6 + t.height > window.innerHeight ? r.top - t.height - 6 : r.bottom + 6;
    tip.setCssProps({ "--datavars-tip-left": left + "px", "--datavars-tip-top": top + "px" });
  });
  span.addEventListener("mouseleave", hide);
  span.addEventListener("mousedown", hide);
}

const isEditClick = (e) => e.button === 0 && (Platform.isMacOS ? e.metaKey : e.ctrlKey);

/** Ctrl/Cmd+click a value to edit it. A plain click is left to the editor (shows {{...}}). */
function attachEditHandlers(span, plugin, filePath, expr, note, line) {
  span.addEventListener("mousedown", (e) => {
    if (!isEditClick(e)) return;
    e.preventDefault();
    e.stopPropagation();
    // Only open the window when there's something to edit (not for {{items.length}}, groups, constants).
    if (editTargets(expr, note, line).paths.length) new EditValuesModal(plugin, filePath, expr, line).open();
  });
  span.addEventListener("click", (e) => {
    if (isEditClick(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
}

class ValueWidget extends WidgetType {
  constructor(out, expr, plugin, filePath, note, line) {
    super();
    this.out = out;
    this.expr = expr;
    this.plugin = plugin;
    this.filePath = filePath;
    this.note = note;
    this.line = line;
  }

  eq(o) {
    return o.expr === this.expr && o.out.value === this.out.value && o.out.error === this.out.error &&
      o.filePath === this.filePath && o.note === this.note && o.line === this.line;
  }

  toDOM() {
    const s = createSpan();
    fillSpan(s, this.out, this.expr, this.note, this.line);
    attachEditHandlers(s, this.plugin, this.filePath, this.expr, this.note, this.line);
    return s;
  }

  // Ctrl/Cmd+click goes to our handler; a plain click goes to the editor (shows {{...}}).
  ignoreEvent(e) {
    return (e.type === "mousedown" || e.type === "click") && isEditClick(e);
  }
}

function errorBox(el, title, msg) {
  const box = el.createDiv({ cls: "datavars-block-error" });
  box.createEl("strong", { text: title });
  box.createEl("pre", { text: msg });
}

// ---- writing data ---------------------------------------------------------------------

/** Write values into the JSON data file in one save (creating the file if needed), keeping the rest intact. */
async function writeDataValues(app, dataFile, entries) {
  const write = (text) => {
    const obj = text.trim() ? JSON.parse(text) : {};
    for (const [path, value] of entries) setPath(obj, path, value);
    return formatJson(obj) + "\n";
  };
  const f = app.vault.getAbstractFileByPath(normalizePath(dataFile));
  if (f instanceof TFile) await app.vault.process(f, write);
  else await app.vault.create(normalizePath(dataFile), write(""));
}

async function readJson(app, dataFile) {
  const f = app.vault.getAbstractFileByPath(normalizePath(dataFile));
  return f instanceof TFile ? JSON.parse(await app.vault.read(f)) : null;
}

// ---- edit window ----------------------------------------------------------------------

/**
 * Ctrl+click window. A data value: edit it. A calculated value: edit the data values it's
 * calculated from, with a live preview of the result.
 */
class EditValuesModal extends Modal {
  constructor(plugin, filePath, expr, line) {
    super(plugin.app);
    this.plugin = plugin;
    this.filePath = filePath;
    this.expr = expr;
    this.line = line;
  }

  onOpen() {
    void this.build();
  }

  async build() {
    const { contentEl } = this;
    const res = await this.plugin.getData(this.filePath);
    if (!res || !res.data) {
      this.close();
      return;
    }
    const targets = editTargets(this.expr, res, this.line);
    this.setTitle(targets.direct ? "Edit value" : "Edit inputs");

    const closeOnly = (msg) => {
      contentEl.createEl("p", { text: msg });
      new Setting(contentEl).addButton((b) => b.setButtonText("Close").setCta().onClick(() => this.close()));
    };
    if (!targets.paths.length) {
      closeOnly("Nothing to edit here.");
      return;
    }

    // Current values from the file itself, in case it changed since the note was rendered.
    let data;
    try {
      data = await readJson(this.app, res.dataFile);
    } catch (e) {
      closeOnly("Can't read " + res.dataFile + ": " + e.message);
      return;
    }
    const fields = targets.paths
      .map((path) => ({ path, current: getPath(data, path) }))
      .filter((f) => f.current !== undefined && isPlain(f.current));
    if (!fields.length) {
      closeOnly("These values are no longer in " + res.dataFile + ".");
      return;
    }
    const before = evalExpr(this.expr, res.scopeAt(this.line));

    if (!targets.direct) contentEl.createDiv({ cls: "datavars-edit-source", text: "{{" + this.expr + "}}" });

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

    const parse = (f) => (typeof f.current === "string" ? f.input : parseValue(f.input));
    const fieldError = (f) => {
      if (f.input.trim() === "") return "enter a value";
      const v = parse(f);
      if (typeof f.current === "number" && typeof v !== "number") return "must be a number";
      if (typeof f.current === "boolean" && typeof v !== "boolean") return "must be true or false";
      return null;
    };
    const update = () => {
      const errors = fields.map((f) => ({ path: f.path, msg: fieldError(f) })).filter((e) => e.msg !== null);
      fields.forEach((f) => f.text.inputEl.toggleClass("datavars-input-error", !!fieldError(f)));
      const changed = fields.filter((f) => !fieldError(f) && parse(f) !== f.current);
      fields.forEach((f) => f.was.toggleClass("is-visible", changed.includes(f)));
      if (result) {
        const overrides = {};
        fields.forEach((f) => {
          if (!fieldError(f)) overrides[f.path] = parse(f);
        });
        const r = evalTracked(this.expr, res, this.line, overrides);
        const now = r.error ? "error" : formatValue(r.raw);
        result.setText("Result: " + (before.value !== undefined && before.value !== now ? before.value + " → " + now : now));
      }
      errorLine.setText(errors.length ? errors[0].path + ": " + errors[0].msg : "");
      if (this.saveBtn) this.saveBtn.setDisabled(errors.length > 0 || !changed.length);
      return { errors, changed };
    };
    const save = async () => {
      const { errors, changed } = update();
      if (errors.length || !changed.length) return;
      try {
        await writeDataValues(this.app, res.dataFile, changed.map((f) => [f.path, parse(f)]));
      } catch (e) {
        errorLine.setText("Couldn't write " + res.dataFile + ": " + e.message);
        return;
      }
      new Notice(changed.length === 1 ? changed[0].path + " = " + formatValue(parse(changed[0])) : "Updated " + changed.length + " values in " + res.dataFile);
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
      fields[0].text.inputEl.focus();
      fields[0].text.inputEl.select();
    }, 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ---- {{ autocomplete and "Add value" ---------------------------------------------

/** Autocomplete after {{ : the data's top-level names, fields after a dot, and "Add value". */
class ValueSuggest extends EditorSuggest {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.limit = 50;
  }

  onTrigger(cursor, editor, file) {
    if (!file) return null;
    const before = editor.getLine(cursor.line).slice(0, cursor.ch);
    const m = before.match(/\{\{([^{}\n]*)$/);
    if (!m) return null;
    return { start: { line: cursor.line, ch: cursor.ch - m[1].length }, end: cursor, query: m[1] };
  }

  async getSuggestions(ctx) {
    const res = await this.plugin.getData(ctx.file.path);
    const q = ctx.query.trim();
    const out = [];
    const data = res && res.data;
    const scope = res ? res.scopeAt(ctx.start.line) : null;
    if (data) {
      const dot = q.lastIndexOf(".");
      const base = dot > 0 ? q.slice(0, dot) : null;
      const part = (dot > 0 ? q.slice(dot + 1) : q).toLowerCase();
      let obj = data;
      let keys = null;
      if (base) {
        try {
          obj = runFormula(base, scope);
        } catch {
          obj = null;
        }
      } else {
        // Top level: the defines in effect here, then the data's names.
        const defined = Object.keys(res.versions).filter((n) => Object.prototype.hasOwnProperty.call(scope, n));
        keys = [...defined, ...Object.keys(data).filter((k) => !defined.includes(k))];
        obj = scope;
      }
      if (obj && typeof obj === "object") {
        keys = keys || Object.keys(obj);
        const starts = keys.filter((k) => k.toLowerCase().startsWith(part));
        const contains = keys.filter((k) => !starts.includes(k) && k.toLowerCase().includes(part));
        for (const k of [...starts, ...contains]) out.push({ kind: "value", insert: (base ? base + "." : "") + k, value: obj[k] });
      }
    }
    const exists = q && res && (() => {
      try {
        return runFormula(q, scope) !== undefined;
      } catch {
        return false;
      }
    })();
    if (res && res.dataFile && !exists && (q === "" || PATH_RE.test(q))) out.push({ kind: "create", query: q });
    return out;
  }

  renderSuggestion(item, el) {
    el.addClass("datavars-suggest");
    if (item.kind === "create") {
      el.createSpan({ cls: "datavars-suggest-create", text: item.query ? "+ Add “" + item.query + "” to the data" : "+ Add a value to the data" });
      return;
    }
    el.createSpan({ cls: "datavars-suggest-name", text: item.insert });
    el.createSpan({ cls: "datavars-suggest-value", text: summarize(item.value) });
  }

  selectSuggestion(item) {
    const { editor, start, end, file } = this.context;
    // Swallow closing braces that were already typed or auto-paired.
    const after = editor.getLine(end.line).slice(end.ch).match(/^\}{0,2}/)[0];
    const to = { line: end.line, ch: end.ch + after.length };
    this.close();
    if (item.kind === "value") {
      editor.replaceRange(item.insert + "}}", start, to);
      editor.setCursor({ line: start.line, ch: start.ch + item.insert.length + 2 });
    } else {
      new AddValueModal(this.plugin, { editor, file, from: { line: start.line, ch: start.ch - 2 }, to, query: item.query }).open();
    }
  }
}

/** Form: data path and value. Writes the value to the data file and inserts {{path}}. */
class AddValueModal extends Modal {
  constructor(plugin, opts) {
    super(plugin.app);
    this.plugin = plugin;
    this.opts = opts;
  }

  onOpen() {
    void this.build();
  }

  async build() {
    const { contentEl } = this;
    const res = await this.plugin.getData(this.opts.file.path);
    this.dataFile = res && res.dataFile;
    if (!this.dataFile) {
      contentEl.createEl("p", { text: "This note has no data file. Add 'data: path/to/file.json' to its frontmatter." });
      return;
    }
    try {
      this.data = (await readJson(this.app, this.dataFile)) || {};
    } catch (e) {
      contentEl.createEl("p", { cls: "datavars-var-error", text: "Can't read " + this.dataFile + ": " + e.message });
      return;
    }

    this.setTitle("Add value");
    let path = this.opts.query;
    let value = "";
    new Setting(contentEl).setName("Path").setDesc("Where it goes in " + this.dataFile + ", for example shop.slots.")
      .addText((t) => {
        this.pathInput = t;
        t.setPlaceholder("shop.slots").setValue(path).onChange((v) => {
          path = v.trim();
          this.validate(path, value);
        });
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
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        void this.submit(path, value);
      }
    });
    this.validate(path, value);
    (path ? this.valueInput : this.pathInput).inputEl.focus();
  }

  /** Returns an error message, or null when the form can be submitted. */
  validate(path, value) {
    let error = null;
    let info = "";
    const existing = path && PATH_RE.test(path) ? getPath(this.data, path) : undefined;
    if (!PATH_RE.test(path)) error = "Path looks like group.key, for example shop.slots.";
    else if (existing !== undefined) info = path + " already exists (" + summarize(existing) + "). Add inserts it; Value is ignored.";
    else if (pathWriteError(this.data, path)) error = "Can't use " + path + ": " + pathWriteError(this.data, path) + ".";
    else if (value.trim() === "") error = "Enter a value.";
    else info = "Adds " + path + " = " + formatValue(parseValue(value)) + " to " + this.dataFile + ".";
    if (this.valueInput) this.valueInput.setDisabled(existing !== undefined);
    if (this.status) {
      this.status.setText(error || info);
      this.status.toggleClass("datavars-var-error", !!error);
    }
    if (this.createBtn) this.createBtn.setDisabled(!!error);
    return error;
  }

  async submit(path, value) {
    if (this.validate(path, value)) return;
    const { editor, from, to } = this.opts;
    try {
      if (getPath(this.data, path) === undefined) await writeDataValues(this.app, this.dataFile, [[path, parseValue(value)]]);
    } catch (e) {
      this.status.setText("Couldn't write " + this.dataFile + ": " + e.message);
      this.status.addClass("datavars-var-error");
      return;
    }
    editor.replaceRange("{{" + path + "}}", from, to);
    editor.setCursor({ line: from.line, ch: from.ch + path.length + 4 });
    new Notice("Added " + path + " to " + this.dataFile);
    this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ---- checker results ----------------------------------------------------------------

class CheckResultsModal extends Modal {
  constructor(app, file, problems, editor) {
    super(app);
    this.file = file;
    this.problems = problems;
    this.editor = editor;
  }

  onOpen() {
    const errors = this.problems.filter((p) => p.severity === "error").length;
    const warnings = this.problems.length - errors;
    this.setTitle("Check: " + this.file.basename);
    if (!this.problems.length) {
      this.contentEl.createEl("p", { text: "No problems found." });
      return;
    }
    this.contentEl.createEl("p", {
      cls: "datavars-check-summary",
      text: [errors && errors + (errors === 1 ? " error" : " errors"), warnings && warnings + (warnings === 1 ? " warning" : " warnings")].filter(Boolean).join(", "),
    });
    const list = this.contentEl.createDiv({ cls: "datavars-check-list" });
    for (const p of this.problems) {
      const row = list.createDiv({ cls: "datavars-check-row is-" + p.severity });
      row.createSpan({ cls: "datavars-check-line", text: "Line " + p.line });
      row.createSpan({ cls: "datavars-check-message", text: p.message });
      row.addEventListener("click", () => {
        this.close();
        if (this.editor) {
          this.editor.setCursor({ line: p.line - 1, ch: 0 });
          this.editor.scrollIntoView({ from: { line: p.line - 1, ch: 0 }, to: { line: p.line - 1, ch: 0 } }, true);
          this.editor.focus();
        }
      });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/** Live Preview: show values in place of {{...}} unless the cursor is on them. */
function livePreviewExtension(plugin) {
  return ViewPlugin.fromClass(class {
    constructor(view) {
      this.decorations = this.build(view);
    }

    update(u) {
      if (u.docChanged || u.viewportChanged || u.selectionSet ||
          u.transactions.some((t) => t.effects.some((e) => e.is(refreshEffect)))) {
        this.decorations = this.build(u.view);
      }
    }

    build(view) {
      const builder = new RangeSetBuilder();
      if (!view.state.field(editorLivePreviewField, false)) return builder.finish();
      const info = view.state.field(editorInfoField, false);
      const file = info && info.file;
      if (!file) return builder.finish();
      const res = plugin.getDataSync(file.path);
      if (!res) return builder.finish();

      const tree = syntaxTree(view.state);
      const sel = view.state.selection.ranges;
      for (const { from, to } of view.visibleRanges) {
        const text = view.state.doc.sliceString(from, to);
        VAR_RE.lastIndex = 0;
        let m;
        while ((m = VAR_RE.exec(text))) {
          const start = from + m.index;
          const end = start + m[0].length;
          if (sel.some((r) => r.from <= end && r.to >= start)) continue;
          let names = "";
          for (let n = tree.resolveInner(start + 2, 1); n; n = n.parent) names += n.name + " ";
          if (SKIP_NODE.test(names)) continue;
          const line = view.state.doc.lineAt(start).number - 1;
          const out = res.dataError ? { error: res.dataError } : evalExpr(m[1], res.scopeAt(line));
          builder.add(start, end, Decoration.replace({ widget: new ValueWidget(out, m[1], plugin, file.path, res, line) }));
        }
      }
      return builder.finish();
    }
  }, { decorations: (v) => v.decorations });
}

// ---- plugin -------------------------------------------------------------------------

export default class DataVarsPlugin extends Plugin {
  async onload() {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) || {}) };
    this.cache = new Map(); // note path -> { promise, done, result }
    this.live = new Set();  // rendered each blocks, re-run when data changes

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

    // ```define: hidden (default) or a short list of names and values. Errors always show.
    this.registerMarkdownCodeBlockProcessor("define", (source, el, ctx) =>
      this.liveBlock(el, ctx, async () => {
        el.removeClass("datavars-hidden");
        const res = await this.getData(ctx.sourcePath);
        if (!res) return;
        const info = ctx.getSectionInfo(el);
        const statements = res.defineStatements.filter((s) => (info ? s.block === info.lineStart : true));
        const errors = statements.filter((s) => s.error);
        if (errors.length && !res.dataError) {
          errorBox(el, "define: error", errors.map((s) => "Line " + (s.line + 1) + ": " + s.error).join("\n"));
          return;
        }
        if (!this.settings.showDefines) {
          el.addClass("datavars-hidden");
          return;
        }
        const table = el.createEl("table", { cls: "datavars-define" });
        for (const s of statements) {
          const v = res.versions[s.name] && res.versions[s.name].find((x) => x.line === s.line);
          const row = table.createEl("tr");
          row.createEl("td", { cls: "datavars-define-name", text: s.name });
          row.createEl("td", { cls: "datavars-define-formula", text: s.formula });
          row.createEl("td", { cls: "datavars-define-value", text: v && v.value !== undefined ? summarize(v.value) : "" });
        }
      }));

    // ```each: repeat markdown for every item of a list.
    this.registerMarkdownCodeBlockProcessor("each", (source, el, ctx) =>
      this.liveBlock(el, ctx, async (child) => {
        const res = await this.getData(ctx.sourcePath);
        if (!res || res.dataError) {
          errorBox(el, "each: error", (res && res.dataError) || "No data");
          return;
        }
        const info = ctx.getSectionInfo(el);
        let md;
        try {
          md = expandEach(source, res.scopeAt(info ? info.lineStart : Infinity));
        } catch (e) {
          errorBox(el, "each: error", String(e.message || e));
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

  async checkAndShow(editor, file) {
    const { problems } = await checkNote(editor.getValue(), {
      readFile: (p) => this.readVaultFile(p),
      defaultDataFile: this.settings.dataFile || null,
    });
    new CheckResultsModal(this.app, file, problems, editor).open();
  }

  /** Render a code block now, and again whenever its note's data changes. */
  liveBlock(el, ctx, render) {
    const child = new MarkdownRenderChild(el);
    const entry = {
      run: async () => {
        el.empty();
        await render(child);
      },
    };
    child.onunload = () => this.live.delete(entry);
    ctx.addChild(child);
    this.live.add(entry);
    return entry.run();
  }

  getData(path) {
    let entry = this.cache.get(path);
    if (!entry) {
      entry = { done: false };
      entry.promise = this.loadNote(path).then((r) => {
        entry.result = r;
        entry.done = true;
        return r;
      });
      this.cache.set(path, entry);
    }
    return entry.promise;
  }

  getDataSync(path) {
    const entry = this.cache.get(path);
    if (entry && entry.done) return entry.result;
    if (!entry) void this.getData(path).then(() => this.refreshAll());
    return null;
  }

  /** Read a vault file's text, or null if it doesn't exist. */
  async readVaultFile(p) {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(p));
    return f instanceof TFile ? this.app.vault.read(f) : null;
  }

  async loadNote(path) {
    const note = this.app.vault.getAbstractFileByPath(path);
    if (!(note instanceof TFile)) return null;
    const text = await this.app.vault.read(note);
    const res = await loadNoteData(text, (p) => this.readVaultFile(p), this.settings.dataFile || null);
    res.dataPath = res.dataFile ? normalizePath(res.dataFile) : null;
    return res;
  }

  replaceInDom(el, res, sourcePath, line) {
    const walker = activeDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeValue.includes("{{") && !(n.parentElement && n.parentElement.closest(SKIP_DOM))) nodes.push(n);
    }
    for (const node of nodes) {
      const text = node.nodeValue;
      const frag = activeDocument.createDocumentFragment();
      let last = 0;
      VAR_RE.lastIndex = 0;
      let m;
      while ((m = VAR_RE.exec(text))) {
        frag.appendChild(activeDocument.createTextNode(text.slice(last, m.index)));
        const span = createSpan();
        const out = res.dataError ? { error: res.dataError } : evalExpr(m[1], res.scopeAt(line));
        fillSpan(span, out, m[1], res, line);
        attachEditHandlers(span, this, sourcePath, m[1], res, line);
        frag.appendChild(span);
        last = m.index + m[0].length;
      }
      frag.appendChild(activeDocument.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
  }

  refreshAll() {
    this.app.workspace.getLeavesOfType("markdown").forEach((leaf) => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) return;
      if (view.getMode() === "preview") view.previewMode.rerender(true);
      const cm = view.editor && view.editor.cm;
      if (cm) cm.dispatch({ effects: refreshEffect.of(null) });
    });
    for (const entry of this.live) void entry.run();
  }
}
