// Lodestar 3.4 — Write true.
// A green-screen Markdown word processor in the spirit of WordStar and the
// DOS-era word processors. MIT licence. Not affiliated with the owners of WordStar.

import { EditorState, EditorSelection, Compartment, StateField, StateEffect } from "@codemirror/state";
import { EditorView, keymap, drawSelection, Decoration, ViewPlugin, WidgetType, highlightSpecialChars } from "@codemirror/view";
import {
  defaultKeymap, history, historyKeymap, indentWithTab, undo, redo,
  cursorCharLeft, cursorCharRight, cursorLineUp, cursorLineDown, cursorGroupLeft, cursorGroupRight,
  cursorPageUp, cursorPageDown, cursorLineBoundaryBackward, cursorLineBoundaryForward, cursorDocStart, cursorDocEnd,
  deleteCharForward, deleteCharBackward, deleteGroupForward, deleteLine, deleteToLineEnd, deleteToLineStart,
} from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxHighlighting, HighlightStyle, syntaxTree } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { marked } from "marked";

const VERSION = "3.4.0";
const APP = "Lodestar 3.4";
const PAGE_LINES = 55; // WordStar: 66-line page less 3 top and 8 bottom margin lines
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const MODS = ["Shift", "Control", "Alt", "Meta", "CapsLock", "AltGraph"];

/* ================================================================ storage */

const store = {
  get(k, d) { try { const v = localStorage.getItem("lodestar." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("lodestar." + k, JSON.stringify(v)); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem("lodestar." + k); } catch { /* ignore */ } },
};

// Disk file handles (desktop Chrome and Edge) can't go in localStorage.
const idb = {
  db: null,
  open() {
    if (!this.db) this.db = new Promise((res, rej) => {
      const r = indexedDB.open("lodestar", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return this.db;
  },
  async run(mode, fn) {
    try {
      const db = await this.open();
      return await new Promise((res, rej) => {
        const tx = db.transaction("kv", mode);
        const q = fn(tx.objectStore("kv"));
        tx.oncomplete = () => res(q?.result); tx.onerror = () => rej(tx.error);
      });
    } catch { return undefined; }
  },
  get(k) { return this.run("readonly", (s) => s.get(k)); },
  set(k, v) { return this.run("readwrite", (s) => s.put(v, k)); },
  del(k) { return this.run("readwrite", (s) => s.delete(k)); },
};

// The library is drive A: — every document lives here, saved as you type.
const lib = {
  index() { return store.get("index", []); },
  find(name) { const n = name.toLowerCase(); return this.index().find((d) => d.name.toLowerCase() === n); },
  read(name) { return store.get("doc:" + name, ""); },
  write(name, text) {
    const idx = this.index().filter((d) => d.name !== name);
    idx.push({ name, size: text.length, t: Date.now() });
    const ok = store.set("doc:" + name, text);
    store.set("index", idx);
    return ok;
  },
  remove(name) {
    store.set("index", this.index().filter((d) => d.name !== name));
    store.del("doc:" + name); idb.del("h:" + name);
  },
  async rename(a, b) {
    const text = this.read(a), h = await idb.get("h:" + a);
    this.remove(a); this.write(b, text);
    if (h) idb.set("h:" + b, h);
  },
  sorted() { return this.index().sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true, sensitivity: "base" })); },
};

function cleanName(raw) {
  let n = String(raw || "").trim().replace(/[\\/:*?"<>|]+/g, "-");
  if (!n) return "";
  if (!/\.[a-z0-9]{1,8}$/i.test(n)) n += ".md";
  return n;
}
function uniqueName(base) {
  const n = cleanName(base), dot = n.lastIndexOf(".");
  let name = n, i = 2;
  while (lib.find(name)) name = `${n.slice(0, dot)}-${i++}${n.slice(dot)}`;
  return name;
}
const shown = (name) => (name || "UNTITLED.MD").toUpperCase();

/* =============================================================== settings */

const DEFAULTS = {
  wsKeys: false, phosphor: "green", crt: "full", margin: 65, size: "auto",
  ruler: true, fkeys: true, menu: "demand", spell: false,
};
const settings = Object.assign({}, DEFAULTS, store.get("settings", {}));
const CHOICES = {
  phosphor: ["green", "amber", "white"], crt: ["full", "glow", "off"],
  margin: [65, 72, 80], size: ["auto", "small", "medium", "large"], menu: ["demand", "always"],
};

/* ============================================================= doc state */

const cur = { name: store.get("current", null), handle: null };
if (cur.name && !lib.find(cur.name)) cur.name = null;
let reveal = false;
let overtype = false;
let message = "";
let messageTimer = 0;
let modalKey = null;   // keyboard handler for a status-line prompt
let screenKey = null;  // keyboard handler for a full-screen page
let screenName = "";
let prefix = null;     // active menu: main, K, Q, P, O
let cols = settings.margin;
let lastFind = null;

/* ================================================== editor: what you see */

const hl = HighlightStyle.define([
  { tag: t.strong, class: "cm-b" },
  { tag: t.emphasis, class: "cm-i" },
  { tag: t.strikethrough, class: "cm-s" },
  { tag: t.heading1, class: "cm-h1" },
  { tag: [t.heading2], class: "cm-h2" },
  { tag: [t.heading3, t.heading4, t.heading5, t.heading6], class: "cm-h3" },
  { tag: t.monospace, class: "cm-code" },
  { tag: t.link, class: "cm-link" },
  { tag: [t.url, t.quote, t.contentSeparator], class: "cm-dim" },
  { tag: t.processingInstruction, class: "cm-mk" },
]);

class TextWidget extends WidgetType {
  constructor(text, cls) { super(); this.text = text; this.cls = cls; }
  toDOM() { const s = document.createElement("span"); s.textContent = this.text; s.className = this.cls; s.setAttribute("aria-hidden", "true"); return s; }
  eq(o) { return o.text === this.text && o.cls === this.cls; }
  ignoreEvent() { return false; }
}
const hiddenDeco = Decoration.replace({});
const bulletDeco = Decoration.replace({ widget: new TextWidget("•", "cm-bullet") });
const flagDeco = Decoration.widget({ widget: new TextWidget("<", "cm-flag"), side: 2 });
const HIDE = new Set(["EmphasisMark", "HeaderMark", "CodeMark", "StrikethroughMark"]);
const U_TAG = /<\/?u>/g;
const U_SPAN = /<u>([^]*?)<\/u>/g;

function eachVisibleLine(view, fn) {
  const { doc } = view.state;
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) { const line = doc.lineAt(pos); fn(line); pos = line.to + 1; }
  }
}

// Markdown codes stay hidden until you ask to see them, as WordStar's ^OD did.
function buildHidden(view) {
  const { state } = view;
  const out = [];
  const tree = syntaxTree(state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from, to,
      enter(node) {
        if (node.name === "ListMark") {
          if (/^[-*+]$/.test(state.doc.sliceString(node.from, node.to))) out.push(bulletDeco.range(node.from, node.to));
        } else if (HIDE.has(node.name)) {
          let end = node.to;
          if (node.name === "HeaderMark" && state.doc.sliceString(end, end + 1) === " ") end++;
          if (end > node.from) out.push(hiddenDeco.range(node.from, end));
        }
      },
    });
  }
  eachVisibleLine(view, (line) => {
    for (const m of line.text.matchAll(U_TAG)) out.push(hiddenDeco.range(line.from + m.index, line.from + m.index + m[0].length));
  });
  return Decoration.set(out, true);
}
const hidePlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = buildHidden(view); }
  update(u) { if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = buildHidden(u.view); }
}, {
  decorations: (v) => v.decorations,
  provide: (p) => EditorView.atomicRanges.of((view) => view.plugin(p)?.decorations ?? Decoration.none),
});

// Underline is <u>…</u>, since Markdown has none; the flag column marks hard returns.
const uDeco = Decoration.mark({ class: "cm-u" });
const tagDeco = Decoration.mark({ class: "cm-mk" });
function buildMarks(view) {
  const out = [];
  const last = view.state.doc.lines;
  eachVisibleLine(view, (line) => {
    for (const m of line.text.matchAll(U_SPAN)) {
      const s = line.from + m.index, e = s + m[0].length;
      out.push(tagDeco.range(s, s + 3));
      if (m[1].length) out.push(uDeco.range(s + 3, e - 4));
      out.push(tagDeco.range(e - 4, e));
    }
    if (line.number < last) out.push(flagDeco.range(line.to));
  });
  return Decoration.set(out, true);
}
const marksPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = buildMarks(view); }
  update(u) { if (u.docChanged || u.viewportChanged) this.decorations = buildMarks(u.view); }
}, { decorations: (v) => v.decorations });

// Shift+arrow selections show in reverse video.
const selDeco = Decoration.mark({ class: "cm-rev" });
const selPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view.state); }
  update(u) { if (u.selectionSet || u.docChanged) this.decorations = this.build(u.state); }
  build(s) { return Decoration.set(s.selection.ranges.filter((r) => !r.empty).map((r) => selDeco.range(r.from, r.to)), true); }
}, { decorations: (v) => v.decorations });

/* ---------------------------------------- WordStar block: ^KB … ^KK */

const setBlock = StateEffect.define();
const blockField = StateField.define({
  create: () => ({ b: null, k: null, hidden: false }),
  update(v, tr) {
    if (tr.docChanged) {
      v = { ...v, b: v.b == null ? null : tr.changes.mapPos(v.b, 1), k: v.k == null ? null : tr.changes.mapPos(v.k, -1) };
    }
    for (const e of tr.effects) if (e.is(setBlock)) v = { ...v, ...e.value };
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => {
    if (v.hidden) return Decoration.none;
    const out = [];
    const ok = v.b != null && v.k != null && v.b < v.k;
    if (ok) out.push(selDeco.range(v.b, v.k));
    else {
      if (v.b != null) out.push(Decoration.widget({ widget: new TextWidget("<B>", "cm-bk"), side: 1 }).range(v.b));
      if (v.k != null) out.push(Decoration.widget({ widget: new TextWidget("<K>", "cm-bk"), side: -1 }).range(v.k));
    }
    return Decoration.set(out, true);
  }),
});

/* --------------------------------------------- insert / overtype */

const overtypeHandler = EditorView.inputHandler.of((v, from, to, text) => {
  if (!overtype || from !== to || text.includes("\n") || v.composing) return false;
  const line = v.state.doc.lineAt(from);
  const end = Math.min(line.to, from + text.length);
  if (end === from) return false;
  v.dispatch({ changes: { from, to: end, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.type", scrollIntoView: true });
  return true;
});

const theme = EditorView.theme({
  "&": { color: "var(--fg)", backgroundColor: "transparent", height: "100%" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "var(--lh)" },
  ".cm-content": { caretColor: "transparent", padding: "0" },
  ".cm-line": { padding: "0" },
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": { backgroundColor: "transparent" },
}, { dark: true });

const hideComp = new Compartment();
const spellComp = new Compartment();
const spellExt = () => EditorView.contentAttributes.of({
  spellcheck: settings.spell ? "true" : "false",
  autocorrect: settings.spell ? "on" : "off",
  autocapitalize: "sentences",
  "aria-label": "Document",
});

let saveTimer = 0, countTimer = 0;
const onUpdate = EditorView.updateListener.of((u) => {
  if (u.docChanged) {
    clearTimeout(saveTimer); saveTimer = setTimeout(autosave, 500);
    clearTimeout(countTimer); countTimer = setTimeout(updateCounts, 250);
  }
  if (u.docChanged || u.selectionSet || u.geometryChanged) updateStatus();
});

function makeState(doc) {
  return EditorState.create({
    doc,
    extensions: [
      history(),
      drawSelection({ cursorBlinkRate: reduceMotion ? 0 : 1060 }),
      highlightSpecialChars(),
      EditorView.lineWrapping,
      markdown({ base: markdownLanguage }),
      syntaxHighlighting(hl),
      keymap.of([...historyKeymap, ...defaultKeymap, indentWithTab]),
      hideComp.of(reveal ? [] : hidePlugin),
      marksPlugin, selPlugin, blockField, overtypeHandler,
      spellComp.of(spellExt()),
      onUpdate, theme,
    ],
  });
}

/* ================================================================== DOM */

const statusEl = $("#status");
const leftEl = $("#status-left");
const midEl = $("#status-mid");
const rightEl = $("#status-right");
const promptEl = $("#prompt");
const menuEl = $("#menu");
const rulerWrap = $("#ruler-wrap");
const rulerEl = $("#ruler");
const editorEl = $("#editor");
const fbarEl = $("#fbar");
const screenEl = $("#screen");
const fileInput = $("#file-input");
const printArea = $("#print-area");

const view = new EditorView({ state: makeState(cur.name ? lib.read(cur.name) : ""), parent: editorEl });

/* ================================================== status line & ruler */

let counts = { chars: 0, words: 0 };
function plainText(s) {
  return s.replace(/<\/?u>/g, "").replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "").replace(/(\*\*|__|~~|[*_`])/g, "");
}
function updateCounts() {
  const p = plainText(view.state.doc.toString());
  counts = { chars: p.replace(/\n/g, "").length, words: (p.match(/\S+/g) || []).length };
  updateStatus();
}

function updateStatus() {
  const narrow = window.innerWidth / view.defaultCharacterWidth < 62;
  if (screenName) {
    leftEl.textContent = screenName; midEl.textContent = ""; rightEl.textContent = message;
    return;
  }
  leftEl.textContent = (narrow ? "" : "A:") + shown(cur.name);
  rightEl.textContent = message || (narrow
    ? `${counts.words.toLocaleString()}W`
    : `${counts.chars.toLocaleString()} CHARS  ${counts.words.toLocaleString()} WORDS`);
  document.title = `${shown(cur.name)} – ${APP}`;
  view.requestMeasure({ key: "status", read: measure, write: (m) => writePosition(m, narrow) });
}

// Lines are counted as they appear on screen, wrapping included; hidden
// Markdown codes don't count towards the column, just as WordStar's ^OD.
function measure(v) {
  const head = v.state.selection.main.head;
  const c = v.coordsAtPos(head, 1) || v.coordsAtPos(head, -1);
  const idx = c ? Math.max(0, Math.round((c.top - v.documentTop) / v.defaultLineHeight)) : v.state.doc.lineAt(head).number - 1;
  const start = Math.min(v.moveToLineBoundary(EditorSelection.cursor(head), false).head, head);
  const contentLeft = v.contentDOM.getBoundingClientRect().left;
  const rulerLeft = rulerWrap.getBoundingClientRect().left;
  return { head, idx, start, offset: contentLeft - rulerLeft };
}

function writePosition({ head, idx, start, offset }, narrow) {
  if (screenName) return;
  let col = head - start;
  const plug = reveal ? null : view.plugin(hidePlugin);
  if (plug) plug.decorations.between(start, head, (f, to, d) => { if (!d.spec.widget) col -= Math.min(to, head) - Math.max(f, start); });
  col = Math.max(0, col) + 1;
  const page = Math.floor(idx / PAGE_LINES) + 1, line = (idx % PAGE_LINES) + 1;
  const ins = overtype ? "OVERTYPE" : "INSERT ON";
  midEl.textContent = narrow ? `P${page} L${line} C${col}` : `PAGE ${page}  LINE ${line}  COL ${col}   ${ins}`;
  rulerEl.style.paddingLeft = Math.max(0, offset) + "px";
  const here = rulerEl.querySelector(".here");
  if (here) here.classList.remove("here");
  rulerEl.children[Math.min(col, cols) - 1]?.classList.add("here");
}

// L---!----1----!----2 … R : tab stops every five, tens numbered.
function renderRuler() {
  let html = "";
  for (let i = 1; i <= cols; i++) {
    let ch = "-";
    if (i === 1) ch = "L";
    else if (i === cols) ch = "R";
    else if (i % 10 === 0) ch = String((i / 10) % 10);
    else if (i % 5 === 0) ch = "!";
    html += `<span${/\d/.test(ch) ? ' class="num"' : ""}>${ch}</span>`;
  }
  rulerEl.innerHTML = html;
}

function layout() {
  const cw = view.defaultCharacterWidth || 10;
  const avail = Math.floor(view.scrollDOM.clientWidth / cw) - 4; // edge padding and the flag column
  cols = Math.max(20, Math.min(settings.margin, avail));
  editorEl.style.setProperty("--cols", cols);
  rulerWrap.style.setProperty("--cols", cols);
  renderRuler();
  updateStatus();
}

function msg(text, ms = 3000) {
  message = text;
  clearTimeout(messageTimer);
  messageTimer = ms ? setTimeout(() => { message = ""; messageTimer = 0; updateStatus(); }, ms) : 0;
  updateStatus();
}

/* ================================================== status-line prompts */

function showPrompt(html) { promptEl.innerHTML = html; statusEl.classList.add("prompting"); promptEl.hidden = false; }
function hidePrompt() { promptEl.hidden = true; promptEl.innerHTML = ""; statusEl.classList.remove("prompting"); modalKey = null; }
const refocus = () => { if (!screenKey) view.focus(); };

// WordStar-style one-key answers. keys: [["y","Yes"],["n","No"]]; the first is the default.
function promptKeys(question, keys) {
  return new Promise((res) => {
    showPrompt(`<span class="q">${esc(question)}</span> ` + keys.map(([k, label]) =>
      `<button class="opt" data-k="${k}"><span class="mk">${k.toUpperCase()}</span>${esc(label.slice(1))}</button>`).join(" "));
    const done = (v) => { hidePrompt(); promptEl.onclick = null; refocus(); res(v); };
    promptEl.onclick = (e) => { const o = e.target.closest(".opt"); if (o) done(o.dataset.k); };
    modalKey = (e) => {
      if (MODS.includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      const k = e.key.toLowerCase();
      if (keys.some(([x]) => x === k)) done(k);
      else if (k === "enter") done(keys[0][0]);
      else if (k === "escape") done(null);
    };
  });
}
const promptYesNo = async (q, def = true) => {
  const r = await promptKeys(q, def ? [["y", "Yes"], ["n", "No"]] : [["n", "No"], ["y", "Yes"]]);
  return r === null ? null : r === "y";
};

function promptText(label, value = "") {
  return new Promise((res) => {
    showPrompt(`<form id="pf"><label><span class="q">${esc(label)}</span> <input id="pi" spellcheck="false" autocomplete="off" enterkeyhint="done"></label></form>`);
    const inp = $("#pi");
    inp.value = value; inp.focus(); inp.select();
    const done = (v) => { hidePrompt(); refocus(); res(v); };
    $("#pf").onsubmit = (e) => { e.preventDefault(); done(inp.value.trim() || null); };
    modalKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(null); }
    };
  });
}

/* ==================================================== saving and files */

function autosave() {
  clearTimeout(saveTimer);
  const text = view.state.doc.toString();
  if (!cur.name) {
    if (!text.trim()) return true;
    cur.name = uniqueName("untitled.md");
    store.set("current", cur.name);
  }
  const ok = lib.write(cur.name, text);
  if (!ok) msg("Browser storage is full. Export documents, then delete some.", 8000);
  updateStatus();
  return ok;
}

const PICK_TYPES = [{ description: "Markdown or text", accept: { "text/markdown": [".md", ".markdown"], "text/plain": [".txt"] } }];
const canOpenFS = "showOpenFilePicker" in window;
const canSaveFS = "showSaveFilePicker" in window;

async function ensurePermission(h) {
  const o = { mode: "readwrite" };
  if ((await h.queryPermission(o)) === "granted") return true;
  return (await h.requestPermission(o)) === "granted";
}
async function writeHandle(h, text) { const w = await h.createWritable(); await w.write(text); await w.close(); }
function downloadText(text, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ^KS: saved to drive A: always; also to the linked disk file where there is one.
async function save() {
  if (!autosave()) return false;
  if (!cur.name) { msg("Nothing to save yet"); return true; }
  if (cur.handle?.createWritable) {
    try {
      if (await ensurePermission(cur.handle)) {
        await writeHandle(cur.handle, view.state.doc.toString());
        msg(`SAVED  ${shown(cur.name)} and its disk file`);
        return true;
      }
    } catch { /* fall through */ }
  }
  msg(`SAVED  A:${shown(cur.name)}`);
  return true;
}

async function exportText(text, name) {
  if (canSaveFS) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: name, types: PICK_TYPES });
      await writeHandle(h, text);
      return h;
    } catch (e) { if (e.name !== "AbortError") msg("Could not write that file"); return null; }
  }
  downloadText(text, name);
  return true;
}

async function exportDoc(name = cur.name) {
  if (!name) { msg("Type something first, then export it"); return; }
  if (name === cur.name) autosave();
  const h = await exportText(lib.read(name), name);
  if (h && h !== true) { idb.set("h:" + name, h); if (name === cur.name) cur.handle = h; }
  if (h) msg(`EXPORTED  ${shown(name)}`);
}

async function shareDoc(name = cur.name) {
  if (!name) return;
  if (name === cur.name) autosave();
  const text = lib.read(name);
  const file = new File([text], name, { type: "text/plain" });
  try {
    if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: name });
    else if (navigator.share) await navigator.share({ title: name, text });
    else msg("Sharing isn't available in this browser");
  } catch { /* cancelled */ }
}

function pickFiles(multiple) {
  return new Promise(async (res) => {
    if (canOpenFS) {
      try {
        const hs = await window.showOpenFilePicker({ types: PICK_TYPES, multiple });
        res(await Promise.all(hs.map(async (h) => ({ file: await h.getFile(), handle: h }))));
      } catch { res([]); }
      return;
    }
    fileInput.multiple = multiple;
    fileInput.onchange = () => { res([...fileInput.files].map((file) => ({ file, handle: null }))); fileInput.value = ""; };
    fileInput.oncancel = () => res([]);
    fileInput.click();
  });
}

function openDoc(name) {
  autosave();
  const d = lib.find(name);
  if (!d) return;
  cur.name = d.name; cur.handle = null;
  store.set("current", cur.name);
  view.setState(makeState(lib.read(cur.name)));
  idb.get("h:" + cur.name).then((h) => { if (h && cur.name === d.name) cur.handle = h; });
  closeScreen();
  updateCounts();
  msg(`A:${shown(cur.name)}`);
}

function createDoc(name) {
  autosave();
  lib.write(name, "");
  openDoc(name);
}

// ^KR: read a file into the document at the cursor.
async function readFile() {
  const [f] = await pickFiles(false);
  if (!f) return refocus();
  const text = await f.file.text();
  view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
  msg(`READ  ${shown(f.file.name)}`);
  view.focus();
}

async function renameCurrent() {
  if (!cur.name) { msg("Type something first, then name it"); return; }
  const n = await renameDoc(cur.name);
  if (n) { cur.name = n; store.set("current", n); updateStatus(); }
}
async function renameDoc(name) {
  autosave();
  const raw = await promptText(`RENAME ${shown(name)} TO?`, name);
  const n = cleanName(raw);
  if (!n || n === name) return null;
  if (lib.find(n) && lib.find(n).name !== name) { msg(`${shown(n)} already exists`); return null; }
  await lib.rename(name, n);
  if (cur.name === name) { cur.name = n; store.set("current", n); }
  msg(`RENAMED  ${shown(n)}`);
  return n;
}

/* ============================================================= printing */

marked.use({
  breaks: true,
  renderer: { html(token) { const s = typeof token === "string" ? token : token.text; return s.replace(/<(?!\/?u>)/g, "&lt;"); } },
});
function printText(text) {
  printArea.innerHTML = marked.parse(text).replace(/href="\s*javascript:[^"]*"/gi, 'href="#"');
  window.print();
  refocus();
}
const printDoc = () => { autosave(); printText(view.state.doc.toString()); };

/* =========================================================== formatting */

function toggleWrap(open, close = open) {
  const { state } = view;
  view.dispatch(state.changeByRange((r) => {
    const { from, to } = r, doc = state.doc;
    if (doc.sliceString(from - open.length, from) === open && doc.sliceString(to, to + close.length) === close) {
      return { changes: [{ from: from - open.length, to: from }, { from: to, to: to + close.length }], range: EditorSelection.range(from - open.length, to - open.length) };
    }
    const sel = doc.sliceString(from, to);
    if (sel.length >= open.length + close.length && sel.startsWith(open) && sel.endsWith(close)) {
      return { changes: { from, to, insert: sel.slice(open.length, sel.length - close.length) }, range: EditorSelection.range(from, to - open.length - close.length) };
    }
    return { changes: [{ from, insert: open }, { from: to, insert: close }], range: EditorSelection.range(from + open.length, to + open.length) };
  }), { scrollIntoView: true, userEvent: "input" });
  view.focus();
}

// Replace or toggle a line prefix (#, >, -) on every selected line.
function linePrefix(re, insert, toggle) {
  const { state } = view;
  const changes = [], seen = new Set();
  for (const r of state.selection.ranges) {
    for (let n = state.doc.lineAt(r.from).number; n <= state.doc.lineAt(r.to).number; n++) {
      if (seen.has(n)) continue; seen.add(n);
      const line = state.doc.line(n), m = re.exec(line.text);
      const has = m && (!toggle || m[0] === insert);
      changes.push({ from: line.from, to: line.from + (m ? m[0].length : 0), insert: toggle && has ? "" : insert });
    }
  }
  view.dispatch({ changes, userEvent: "input" });
  view.focus();
}
const HEAD_RE = /^#{1,6}\s+/;
const setHeading = (n) => linePrefix(HEAD_RE, n ? "#".repeat(n) + " " : "", false);

/* ======================================================= block commands */

function blockRange() {
  const v = view.state.field(blockField);
  if (!v.hidden && v.b != null && v.k != null && v.b < v.k) return { from: v.b, to: v.k };
  const s = view.state.selection.main;
  return s.empty ? null : { from: s.from, to: s.to };
}
function noBlock() { msg("No block. Mark it with ^KB and ^KK, or Shift+arrows."); view.focus(); }

function markB() {
  const s = view.state.selection.main;
  view.dispatch({ effects: setBlock.of(s.empty ? { b: s.head, hidden: false } : { b: s.from, k: s.to, hidden: false }), selection: { anchor: s.head } });
  view.focus();
}
function markK() {
  const s = view.state.selection.main;
  view.dispatch({ effects: setBlock.of(s.empty ? { k: s.head, hidden: false } : { b: s.from, k: s.to, hidden: false }), selection: { anchor: s.head } });
  view.focus();
}
function hideBlock() {
  const v = view.state.field(blockField);
  view.dispatch({ effects: setBlock.of({ hidden: !v.hidden }), selection: { anchor: view.state.selection.main.head } });
  view.focus();
}
function copyBlock() {
  const r = blockRange(); if (!r) return noBlock();
  const text = view.state.sliceDoc(r.from, r.to), at = view.state.selection.main.head;
  view.dispatch({ changes: { from: at, insert: text }, effects: setBlock.of({ b: at, k: at + text.length, hidden: false }), selection: { anchor: at }, userEvent: "input", scrollIntoView: true });
  view.focus();
}
function moveBlock() {
  const r = blockRange(); if (!r) return noBlock();
  const at = view.state.selection.main.head;
  if (at > r.from && at < r.to) { msg("Move the cursor outside the block first"); return view.focus(); }
  const text = view.state.sliceDoc(r.from, r.to), len = r.to - r.from;
  const newAt = at >= r.to ? at - len : at;
  view.dispatch({ changes: [{ from: r.from, to: r.to }, { from: at, insert: text }], effects: setBlock.of({ b: newAt, k: newAt + len, hidden: false }), selection: { anchor: newAt }, userEvent: "move", scrollIntoView: true });
  view.focus();
}
function delBlock() {
  const r = blockRange(); if (!r) return noBlock();
  view.dispatch({ changes: { from: r.from, to: r.to }, effects: setBlock.of({ b: null, k: null }), selection: { anchor: r.from }, userEvent: "delete", scrollIntoView: true });
  view.focus();
}
async function writeBlock() {
  const r = blockRange(); if (!r) return noBlock();
  const name = cleanName(await promptText("WRITE BLOCK TO FILE?", "block.md"));
  if (name && await exportText(view.state.sliceDoc(r.from, r.to), name)) msg(`WRITTEN  ${shown(name)}`);
  view.focus();
}
function gotoMarker(which) {
  const v = view.state.field(blockField), p = v[which];
  if (p == null) { msg(`No ${which === "b" ? "<B>" : "<K>"} marker set`); return view.focus(); }
  view.dispatch({ selection: { anchor: p }, scrollIntoView: true }); view.focus();
}

/* ================================================== find and replace */

function buildRe(f) {
  let src = f.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (f.opts.includes("w")) src = `\\b${src}\\b`;
  return new RegExp(src, "g" + (f.opts.includes("u") ? "i" : ""));
}

function locate(f, from, back) {
  const text = view.state.doc.toString(), re = buildRe(f);
  if (!back) { re.lastIndex = from; return re.exec(text); }
  let m, last = null;
  while ((m = re.exec(text)) && m.index < from) { last = m; if (!m[0].length) re.lastIndex++; }
  return last;
}

function findNext() {
  if (!lastFind) return find(true);
  const s = view.state.selection.main, back = lastFind.opts.includes("b");
  let m = locate(lastFind, back ? s.from : s.to, back), wrapped = false;
  if (!m && !back) { m = locate(lastFind, 0, false); wrapped = !!m; }
  if (!m) { msg(`*** NOT FOUND ***  ${lastFind.term}`); return view.focus(); }
  view.dispatch({ selection: { anchor: m.index, head: m.index + m[0].length }, scrollIntoView: true });
  if (wrapped) msg("Found again from the top");
  view.focus();
}

async function find(askOptions = settings.wsKeys) {
  const s = view.state.selection.main;
  const seed = !s.empty && s.to - s.from < 60 ? view.state.sliceDoc(s.from, s.to) : lastFind?.term || "";
  const term = await promptText("FIND?", seed);
  if (!term) return;
  let opts = lastFind?.opts ?? "u";
  if (askOptions) opts = (await promptText("OPTIONS? (B back  U ignore case  W whole words)", opts)) ?? "";
  lastFind = { term, opts: opts.toLowerCase().replace(/[^buw]/g, ""), repl: lastFind?.repl };
  findNext();
}

async function replace() {
  const term = await promptText("FIND?", lastFind?.term || "");
  if (!term) return;
  const repl = await promptText("REPLACE WITH?", lastFind?.repl || "");
  if (repl === null && !(await promptYesNo("Replace with nothing?", false))) return;
  const opts = ((await promptText("OPTIONS? (G whole doc  N no asking  U ignore case  W whole words)", "gu")) ?? "").toLowerCase();
  lastFind = { term, repl: repl || "", opts: opts.replace(/[^uw]/g, "") };
  let pos = opts.includes("g") ? 0 : view.state.selection.main.from;
  let n = 0;
  if (opts.includes("n")) {
    const text = view.state.doc.toString(), re = buildRe(lastFind), changes = [];
    re.lastIndex = pos;
    let m;
    while ((m = re.exec(text))) { if (!m[0].length) { re.lastIndex++; continue; } changes.push({ from: m.index, to: m.index + m[0].length, insert: lastFind.repl }); }
    if (changes.length) view.dispatch({ changes, userEvent: "input.replace" });
    n = changes.length;
  } else {
    for (;;) {
      const m = locate(lastFind, pos, false);
      if (!m || !m[0].length) break;
      view.dispatch({ selection: { anchor: m.index, head: m.index + m[0].length }, scrollIntoView: true });
      const a = await promptKeys("REPLACE?", [["y", "Yes"], ["n", "No"], ["a", "All the rest"]]);
      if (a === null) break;
      if (a === "n") { pos = m.index + m[0].length; continue; }
      if (a === "a") {
        const text = view.state.doc.toString(), re = buildRe(lastFind), changes = [];
        re.lastIndex = m.index;
        let x;
        while ((x = re.exec(text))) { if (!x[0].length) { re.lastIndex++; continue; } changes.push({ from: x.index, to: x.index + x[0].length, insert: lastFind.repl }); }
        view.dispatch({ changes, userEvent: "input.replace" });
        n += changes.length; break;
      }
      view.dispatch({ changes: { from: m.index, to: m.index + m[0].length, insert: lastFind.repl }, selection: { anchor: m.index + lastFind.repl.length }, userEvent: "input.replace" });
      pos = m.index + lastFind.repl.length; n++;
    }
  }
  msg(n ? `${n} REPLACED` : `*** NOT FOUND ***  ${term}`);
  view.focus();
}

async function gotoLine() {
  const raw = await promptText("GO TO LINE?", "");
  const n = parseInt(raw, 10);
  if (!n) return;
  const line = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, n)));
  view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
  view.focus();
}

/* ======================================================= screen options */

function toggleReveal() {
  reveal = !reveal;
  view.dispatch({ effects: hideComp.reconfigure(reveal ? [] : hidePlugin) });
  document.body.classList.toggle("reveal", reveal);
  msg(reveal ? "CODES SHOWN" : "CODES HIDDEN");
  view.focus();
}
function toggleInsert() { overtype = !overtype; updateStatus(); view.focus(); }
function toggleRuler() { settings.ruler = !settings.ruler; saveSettings(); view.focus(); }
function cyclePhosphor() { cycleSetting("phosphor"); msg(`${settings.phosphor.toUpperCase()} PHOSPHOR`); view.focus(); }
async function setMargin() {
  const n = parseInt(await promptText("RIGHT MARGIN (COLUMN NUMBER)?", String(settings.margin)), 10);
  if (n >= 20 && n <= 132) { settings.margin = n; saveSettings(); }
  else if (n) msg("Choose a column from 20 to 132");
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => msg("Full screen isn't available here"));
  view.focus();
}

const nav = (fn) => () => { fn(view); };

/* ============================================================ commands */

const COMMANDS = {
  // files
  save, done: () => { autosave(); showOpening(); }, opening: () => { autosave(); showOpening(); },
  newDoc: async () => { const n = cleanName(await promptText("NEW DOCUMENT NAME?", "")); if (n) { if (lib.find(n)) openDoc(lib.find(n).name); else createDoc(n); } },
  rename: renameCurrent, exportDoc: () => exportDoc(), share: () => shareDoc(), print: printDoc, readFile,
  // block
  markB, markK, hideBlock, copyBlock, moveBlock, delBlock, writeBlock,
  selectAll: () => { view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }); view.focus(); },
  // quick
  find: () => find(), findPlain: () => find(false), replace, findNext, gotoLine,
  lineStart: nav(cursorLineBoundaryBackward), lineEnd: nav(cursorLineBoundaryForward),
  docStart: nav(cursorDocStart), docEnd: nav(cursorDocEnd),
  gotoB: () => gotoMarker("b"), gotoK: () => gotoMarker("k"),
  delEol: nav(deleteToLineEnd), delBol: nav(deleteToLineStart),
  // editing
  undo: () => { undo(view); view.focus(); }, redo: () => { redo(view); view.focus(); },
  delLine: nav(deleteLine), delWord: nav(deleteGroupForward), delChar: nav(deleteCharForward), backspace: nav(deleteCharBackward),
  up: nav(cursorLineUp), down: nav(cursorLineDown), left: nav(cursorCharLeft), right: nav(cursorCharRight),
  wordLeft: nav(cursorGroupLeft), wordRight: nav(cursorGroupRight), pageUp: nav(cursorPageUp), pageDown: nav(cursorPageDown),
  insert: toggleInsert,
  // print styles
  bold: () => toggleWrap("**"), underline: () => toggleWrap("<u>", "</u>"), italic: () => toggleWrap("_"), strike: () => toggleWrap("~~"),
  h1: () => setHeading(1), h2: () => setHeading(2), h3: () => setHeading(3), h0: () => setHeading(0),
  quote: () => linePrefix(/^>\s?/, "> ", true), list: () => linePrefix(/^[-*+]\s+/, "- ", true),
  // on-screen
  codes: toggleReveal, ruler: toggleRuler, margin: setMargin, fullscreen: toggleFullscreen, phosphor: cyclePhosphor,
  setup: showSetup, help: showHelp,
  menuMain: () => openMenu("main"),
};
function run(cmd) {
  if (cmd.startsWith("menu:")) return openMenu(cmd.slice(5));
  closeMenu(true);
  COMMANDS[cmd]?.();
}

/* =============================================================== menus */

// Each item: [key, label, command]. A missing command makes it a note.
const MENUS = {
  main: {
    title: "M A I N   M E N U",
    cols: [
      ["Menus", [["K", "File and block", "menu:K"], ["Q", "Quick: find, go to", "menu:Q"], ["P", "Print styles", "menu:P"], ["O", "On-screen", "menu:O"]]],
      ["Other", [["D", "Directory of A:", "opening"], ["J", "Help", "help"], ["U", "Undo", "undo"], ["L", "Find again", "findNext"]]],
    ],
    ws: ["Cursor", [["^S ^D", "char left, right"], ["^A ^F", "word left, right"], ["^E ^X", "line up, down"], ["^R ^C", "page up, down"], ["^G ^T", "delete char, word"], ["^Y", "delete line"]]],
  },
  K: {
    title: "B L O C K   &   S A V E   M E N U",
    cols: [
      ["Save", [["S", "Save", "save"], ["D", "Done: to directory", "done"], ["E", "Rename", "rename"], ["X", "Export to file", "exportDoc"], ["P", "Print", "print"]]],
      ["Block", [["B", "Begin block", "markB"], ["K", "End block", "markK"], ["H", "Hide/show block", "hideBlock"], ["A", "Block whole document", "selectAll"]]],
      ["Block action", [["C", "Copy to cursor", "copyBlock"], ["V", "Move to cursor", "moveBlock"], ["Y", "Delete block", "delBlock"], ["W", "Write block to file", "writeBlock"], ["R", "Read file in", "readFile"]]],
    ],
  },
  Q: {
    title: "Q U I C K   M E N U",
    cols: [
      ["Find", [["F", "Find", "find"], ["A", "Find and replace", "replace"], ["L", "Find again", "findNext"], ["I", "Go to line", "gotoLine"]]],
      ["Go to", [["S", "Start of line", "lineStart"], ["D", "End of line", "lineEnd"], ["R", "Top of document", "docStart"], ["C", "End of document", "docEnd"], ["B", "Block begin", "gotoB"], ["K", "Block end", "gotoK"]]],
      ["Delete", [["Y", "To end of line", "delEol"], ["H", "To start of line", "delBol"]]],
    ],
  },
  P: {
    title: "P R I N T   S T Y L E   M E N U",
    cols: [
      ["Style", [["B", "Bold", "bold"], ["S", "Underline", "underline"], ["Y", "Italic", "italic"], ["X", "Strikeout", "strike"]]],
      ["Paragraph", [["1", "Heading 1", "h1"], ["2", "Heading 2", "h2"], ["3", "Heading 3", "h3"], ["0", "Normal text", "h0"], ["Q", "Quotation", "quote"], ["L", "List item", "list"]]],
    ],
  },
  O: {
    title: "O N S C R E E N   M E N U",
    cols: [
      ["Display", [["D", "Show/hide codes", "codes"], ["T", "Ruler on/off", "ruler"], ["R", "Right margin", "margin"], ["C", "Phosphor colour", "phosphor"]]],
      ["Other", [["V", "Insert/overtype", "insert"], ["F", "Full screen", "fullscreen"], ["S", "Setup", "setup"], ["U", "Redo", "redo"]]],
    ],
  },
};

function renderMenu(id, live) {
  const m = MENUS[id];
  const cols = [...m.cols];
  if (id === "main" && settings.wsKeys) cols.push(m.ws);
  const tag = id === "main" ? "" : `^${id}`;
  menuEl.innerHTML =
    `<div class="mtitle"><span class="mpre">${tag}</span><span><span class="deco">&lt; &lt; &lt;  </span>${m.title}<span class="deco">  &gt; &gt; &gt;</span></span><span class="mpre">${live ? "Esc closes" : ""}</span></div>` +
    `<div class="mcols">${cols.map(([head, items]) => `<div class="mcol"><div class="mhead">--${esc(head)}--</div>${items.map(([k, label, cmd]) => cmd
      ? `<button class="mitem" data-cmd="${cmd}" tabindex="-1"><span class="mk">${esc(k)}</span> ${esc(label)}</button>`
      : `<div class="minfo"><span class="mk">${esc(k)}</span> ${esc(label)}</div>`).join("")}</div>`).join("")}</div>`;
  menuEl.hidden = false;
}

function openMenu(id) {
  prefix = id;
  renderMenu(id, true);
  statusEl.classList.add("in-menu");
  view.requestMeasure();
}
function closeMenu(quiet) {
  prefix = null;
  statusEl.classList.remove("in-menu");
  if (settings.menu === "always") renderMenu("main", false);
  else { menuEl.hidden = true; menuEl.innerHTML = ""; }
  if (!quiet) refocus();
  view.requestMeasure();
}

function prefixKey(e) {
  if (MODS.includes(e.key)) return;
  e.preventDefault(); e.stopPropagation();
  if (e.key === "Escape") return closeMenu();
  const k = e.code.startsWith("Key") ? e.code.slice(3) : e.code.startsWith("Digit") ? e.code.slice(5) : e.key.toUpperCase();
  const m = MENUS[prefix];
  const items = m.cols.flatMap(([, it]) => it);
  const hit = items.find(([key, , cmd]) => cmd && key === k);
  if (hit) run(hit[2]);
  else closeMenu();
}

menuEl.addEventListener("pointerdown", (e) => e.preventDefault());
menuEl.addEventListener("click", (e) => { const b = e.target.closest(".mitem"); if (b) run(b.dataset.cmd); });

/* ============================================================ keyboard */

// Function keys follow WordStar 4's key line, and work in both modes.
const FKEYS = {
  F1: "help", F2: "undo", F3: "underline", F4: "bold", F5: "delLine",
  F6: "delWord", F7: "italic", F8: "ruler", F9: "save", F10: "done", "A-Enter": "fullscreen", Insert: "insert",
};
const MODERN = {
  "C-s": "save", "C-o": "opening", "C-n": "newDoc", "C-p": "print",
  "C-b": "bold", "C-i": "italic", "C-u": "underline",
  "A-1": "h1", "A-2": "h2", "A-3": "h3", "A-0": "h0",
  "C-f": "findPlain", "C-h": "replace", "C-l": "findNext", "C-g": "gotoLine",
  "C-y": "redo", "C-S-z": "redo", "C-k": "menu:K",
};
// WordStar's control keys. ^C, ^X and ^V stay modern when text is selected.
const WORDSTAR = {
  "C-e": "up", "C-x": "down", "C-s": "left", "C-d": "right", "C-a": "wordLeft", "C-f": "wordRight",
  "C-r": "pageUp", "C-c": "pageDown", "C-g": "delChar", "C-h": "backspace", "C-t": "delWord", "C-y": "delLine",
  "C-u": "undo", "C-S-z": "redo", "C-l": "findNext", "C-j": "help",
  "C-k": "menu:K", "C-q": "menu:Q", "C-p": "menu:P", "C-o": "menu:O",
};

function comboOf(e) {
  let k = e.key;
  if (k.length === 1) k = e.code.replace(/^Key|^Digit/, "").toLowerCase();
  return (e.ctrlKey || e.metaKey ? "C-" : "") + (e.altKey ? "A-" : "") + (e.shiftKey ? "S-" : "") + k;
}
const keyLabel = (c) => c.replace("C-", "Ctrl+").replace("A-", "Alt+").replace("S-", "Shift+").replace(/\+([a-z])$/, (m, l) => "+" + l.toUpperCase());

function onKey(e) {
  if (modalKey) return modalKey(e);
  if (screenKey) return screenKey(e);
  if (prefix) return prefixKey(e);
  if (e.key === "Escape") { e.preventDefault(); return openMenu("main"); }
  const c = comboOf(e);
  if (settings.wsKeys && (c === "C-c" || c === "C-x") && !view.state.selection.main.empty) return; // copy, cut
  const cmd = FKEYS[c] || (settings.wsKeys ? WORDSTAR[c] : MODERN[c]);
  if (cmd) { e.preventDefault(); e.stopPropagation(); run(cmd); }
}
window.addEventListener("keydown", onKey, true);

/* =================================================== function key line */

const FBAR = [
  ["Esc", "Menu", "menuMain"], ["1", "Help", "help"], ["2", "Undo", "undo"], ["3", "Undrln", "underline"],
  ["4", "Bold", "bold"], ["5", "DelLin", "delLine"], ["6", "DelWrd", "delWord"], ["7", "Italic", "italic"],
  ["8", "Ruler", "ruler"], ["9", "Save", "save"], ["10", "Done", "done"],
];
fbarEl.innerHTML = FBAR.map(([n, label, cmd]) => `<button class="fk" data-cmd="${cmd}" tabindex="-1"><span class="n">${n}</span><span class="l">${label}</span></button>`).join("");
fbarEl.addEventListener("pointerdown", (e) => { if (e.target.closest(".fk")) e.preventDefault(); });
fbarEl.addEventListener("click", (e) => {
  const b = e.target.closest(".fk"); if (!b) return;
  if (b.dataset.cmd === "menuMain" && prefix) return closeMenu();
  run(b.dataset.cmd);
});

/* =================================================== full-screen pages */

function openScreen(name, html, onKey) {
  screenName = name;
  screenEl.innerHTML = html;
  screenEl.hidden = false;
  screenKey = onKey;
  closeMenu(true);
  view.contentDOM.blur();
  updateStatus();
}
function closeScreen() {
  if (screenEl.hidden) return;
  screenEl.hidden = true; screenEl.innerHTML = ""; screenEl.onclick = null;
  screenKey = null; screenName = "";
  updateStatus(); view.focus();
}
const rule = '<div class="rule" aria-hidden="true"></div>';

/* ---------------------------------------- opening menu and directory */

let dirSel = 0;
function fmtSize(n) { return n.toLocaleString(); }
function fmtDate(ms) { const d = new Date(ms); return isNaN(d) ? "" : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }

const OPENING = [
  ["D", "Open or create a document"], ["I", "Import files from device"], ["X", "Export to a file"],
  ["S", "Share a document"], ["P", "Print a document"], ["E", "Rename a document"],
  ["O", "Copy a document"], ["Y", "Delete a document"], ["H", "Setup"], ["J", "Help"],
];

function showOpening(selectName) {
  const docs = lib.sorted();
  if (selectName) dirSel = Math.max(0, docs.findIndex((d) => d.name === selectName));
  else if (cur.name) { const i = docs.findIndex((d) => d.name === cur.name); if (i >= 0) dirSel = i; }
  dirSel = Math.min(dirSel, Math.max(0, docs.length - 1));
  const items = OPENING.filter(([k]) => k !== "S" || navigator.share);
  const total = docs.reduce((a, d) => a + d.size, 0);
  openScreen("OPENING MENU", `
    <div class="brand"><span>${APP}</span><span class="tag">Write true.</span></div>
    ${rule}
    <div class="stitle"><span class="deco">&lt; &lt; &lt;  </span>O P E N I N G   M E N U<span class="deco">  &gt; &gt; &gt;</span></div>
    <div class="ogrid">${items.map(([k, l]) => `<button class="oitem" data-k="${k}"><span class="mk">${k}</span>  ${esc(l)}</button>`).join("")}
      <button class="oitem" data-k="Escape"><span class="mk">Esc</span>  Back to ${esc(shown(cur.name))}</button></div>
    ${rule}
    <div class="dirhead"><span>DIRECTORY OF A:\\</span><span>${docs.length} document${docs.length === 1 ? "" : "s"}, ${fmtSize(total)} characters</span></div>
    <div class="dir" role="listbox" aria-label="Documents">${docs.length ? docs.map((d, i) =>
      `<button class="drow${i === dirSel ? " on" : ""}" data-i="${i}" role="option" aria-selected="${i === dirSel}"><span class="dn">${esc(shown(d.name))}</span><span class="ds">${fmtSize(d.size)}</span><span class="dd">${fmtDate(d.t)}</span></button>`).join("")
      : '<p class="empty">No documents yet. Press D and type a name to start one, or I to import.</p>'}</div>
    <p class="hint">${matchMedia("(pointer: coarse)").matches ? "Tap a name to choose it, tap again to open it." : "↑ ↓ to choose a document, Enter to open it."}</p>`,
    openingKey);
  screenEl.querySelector(".drow.on")?.scrollIntoView({ block: "nearest" });
  screenEl.onclick = (e) => {
    const o = e.target.closest(".oitem");
    if (o) return openingCmd(o.dataset.k);
    const r = e.target.closest(".drow");
    if (r) { const i = +r.dataset.i; if (i === dirSel) openingCmd("Enter"); else { dirSel = i; showOpening(); } }
  };
}

function openingKey(e) {
  if (MODS.includes(e.key)) return;
  e.preventDefault(); e.stopPropagation();
  const n = lib.index().length;
  if (e.key === "ArrowDown") { dirSel = Math.min(n - 1, dirSel + 1); return showOpening(); }
  if (e.key === "ArrowUp") { dirSel = Math.max(0, dirSel - 1); return showOpening(); }
  if (e.key === "Home") { dirSel = 0; return showOpening(); }
  if (e.key === "End") { dirSel = n - 1; return showOpening(); }
  if (e.key === "Escape" || e.key === "F10") return closeScreen();
  if (e.key === "F1") return showHelp(true);
  openingCmd(e.key.length === 1 ? e.key.toUpperCase() : e.key);
}

async function openingCmd(k) {
  const docs = lib.sorted(), sel = docs[dirSel]?.name;
  const need = () => { if (!sel) msg("No document chosen"); return !!sel; };
  switch (k) {
    case "Escape": return closeScreen();
    case "Enter": if (sel) openDoc(sel); else openingCmd("D"); return;
    case "D": {
      const n = cleanName(await promptText("DOCUMENT?", sel || ""));
      if (!n) return;
      const ex = lib.find(n);
      return ex ? openDoc(ex.name) : createDoc(n);
    }
    case "I": {
      const files = await pickFiles(true);
      let last = null;
      for (const { file, handle } of files) {
        let name = cleanName(file.name);
        if (lib.find(name)) {
          const r = await promptYesNo(`${shown(name)} exists. Replace it?`, false);
          if (r === null) break;
          if (!r) name = uniqueName(name);
          else name = lib.find(name).name;
        }
        lib.write(name, await file.text());
        if (handle) idb.set("h:" + name, handle);
        if (name === cur.name) view.setState(makeState(lib.read(name)));
        last = name;
      }
      if (last) msg(`IMPORTED  ${files.length} file${files.length === 1 ? "" : "s"}`);
      return showOpening(last);
    }
    case "X": if (need()) await exportDoc(sel); return;
    case "S": if (need()) await shareDoc(sel); return;
    case "P": if (need()) { autosave(); printText(lib.read(sel)); } return;
    case "E": if (need()) { const n = await renameDoc(sel); if (n) { if (sel === cur.name) updateStatus(); showOpening(n); } } return;
    case "O": {
      if (!need()) return;
      autosave();
      const n = cleanName(await promptText(`COPY ${shown(sel)} TO?`, uniqueName(sel)));
      if (!n) return;
      if (lib.find(n)) { msg(`${shown(n)} already exists`); return; }
      lib.write(n, lib.read(sel)); msg(`COPIED  ${shown(n)}`); return showOpening(n);
    }
    case "Y": {
      if (!need()) return;
      if (!(await promptYesNo(`DELETE ${shown(sel)}? It can't be undone.`, false))) return;
      lib.remove(sel);
      if (sel === cur.name) { cur.name = null; cur.handle = null; store.set("current", null); view.setState(makeState("")); updateCounts(); }
      msg(`DELETED  ${shown(sel)}`); return showOpening();
    }
    case "H": return showSetup(true);
    case "J": return showHelp(true);
  }
}

/* ------------------------------------------------------------- setup */

const SETUP_ROWS = [
  ["wsKeys", "WordStar control keys"], ["phosphor", "Phosphor colour"], ["crt", "Screen glow and scanlines"],
  ["margin", "Right margin"], ["size", "Text size"], ["ruler", "Ruler line"], ["fkeys", "Function key line"],
  ["menu", "Main menu shown"], ["spell", "Spell check"],
];
const VALUE_NAMES = { full: "Glow and scanlines", glow: "Glow only", off: "Off", demand: "When asked", always: "Always" };
const showValue = (v) => (typeof v === "boolean" ? (v ? "Yes" : "No") : typeof v === "number" ? `Column ${v}` : VALUE_NAMES[v] || v[0].toUpperCase() + v.slice(1));

function cycleSetting(k) {
  if (typeof settings[k] === "boolean") settings[k] = !settings[k];
  else { const c = CHOICES[k]; settings[k] = c[(c.indexOf(settings[k]) + 1) % c.length]; }
  saveSettings();
}

function showSetup(fromOpening) {
  const back = () => (fromOpening === true ? showOpening() : closeScreen());
  const render = () => {
    openScreen("SETUP", `
      <div class="stitle"><span class="deco">&lt; &lt; &lt;  </span>S E T U P<span class="deco">  &gt; &gt; &gt;</span></div>
      ${rule}
      <div class="rows">${SETUP_ROWS.map(([k, label], i) =>
        `<button class="row" data-k="${k}"><span class="mk">${i + 1}</span><span class="l">${esc(label)}</span><span class="v">${showValue(settings[k])}</span></button>`).join("")}</div>
      ${rule}
      <p>Press a number to change it, Esc to return.</p>
      <p class="note">With WordStar keys on, ^C and ^X still copy and cut when text is selected, and ^V always pastes. Browsers keep Ctrl+N, Ctrl+T and Ctrl+W for themselves in a tab; install ${APP} as an app to free them.</p>`,
      (e) => {
        if (MODS.includes(e.key)) return;
        e.preventDefault(); e.stopPropagation();
        const n = parseInt(e.key, 10);
        if (n >= 1 && n <= SETUP_ROWS.length) { cycleSetting(SETUP_ROWS[n - 1][0]); render(); }
        else if (["Escape", "Enter", "0"].includes(e.key)) back();
      });
    screenEl.onclick = (e) => { const b = e.target.closest(".row"); if (b) { cycleSetting(b.dataset.k); render(); } };
  };
  render();
}

/* -------------------------------------------------------------- help */

function keyRows(map, extra = []) {
  const names = {
    save: "Save", opening: "Directory (open)", newDoc: "New document", print: "Print", bold: "Bold", italic: "Italic",
    underline: "Underline", h1: "Heading 1", h2: "Heading 2", h3: "Heading 3", h0: "Normal text", findPlain: "Find", find: "Find",
    replace: "Find and replace", findNext: "Find again", gotoLine: "Go to line", redo: "Redo", undo: "Undo", "menu:K": "Block & save menu",
    "menu:Q": "Quick menu", "menu:P": "Print style menu", "menu:O": "On-screen menu", help: "Help", up: "Line up", down: "Line down",
    left: "Character left", right: "Character right", wordLeft: "Word left", wordRight: "Word right", pageUp: "Page up", pageDown: "Page down",
    delChar: "Delete character", backspace: "Backspace", delWord: "Delete word", delLine: "Delete line", ruler: "Ruler on/off",
    done: "Done: to directory", fullscreen: "Full screen", insert: "Insert/overtype",
  };
  const rows = Object.entries(map).map(([k, c]) => [keyLabel(k).replace(/^Ctrl\+([A-Z])$/, settings.wsKeys && map === WORDSTAR ? "^$1" : "Ctrl+$1"), names[c] || c]).concat(extra);
  return `<div class="keys">${rows.map(([k, v]) => `<div><span class="kk">${esc(k)}</span>${esc(v)}</div>`).join("")}</div>`;
}

function showHelp(fromOpening) {
  openScreen("HELP", `
    <div class="brand"><span>${APP}</span><span class="tag">Write true.</span></div>
    ${rule}
    <h2>Menus</h2>
    <p>Esc opens the main menu. Each menu takes one letter, as WordStar did: Esc K S saves. ${settings.wsKeys ? "With WordStar keys on, ^K, ^Q, ^P and ^O open their menus directly." : "Ctrl+K opens the block and save menu directly."}</p>
    <h2>Function keys</h2>
    ${keyRows(FKEYS)}
    <h2>Everyday keys${settings.wsKeys ? " (now replaced by WordStar keys)" : ""}</h2>
    ${keyRows(MODERN, [["Ctrl+Z", "Undo"], ["Ctrl+X C V", "Cut, copy, paste"], ["Shift+arrows", "Mark a block"]])}
    <h2>WordStar keys${settings.wsKeys ? "" : " (turn on in Setup)"}</h2>
    ${keyRows(WORDSTAR, [["^C ^X with block", "Copy, cut"], ["^V", "Paste"]])}
    <h2>Your documents</h2>
    <p>Documents live in this browser as drive A: and are saved as you type. They are plain Markdown: bold is **text**, italic _text_, underline &lt;u&gt;text&lt;/u&gt;, headings start with #. ^OD shows the codes. The &lt; in the right-hand column marks each hard return, as in WordStar.</p>
    <p>Export documents from the directory (F10, then X) to keep copies elsewhere. On a computer, a document you imported or exported is linked to that file, and saving writes to it too.</p>
    ${rule}
    <p class="note">${APP} (${VERSION}). Open source under the MIT licence. Set in the IBM 3270 font by Ricardo Banffy and others. Not affiliated with the owners of WordStar or AppleWorks.</p>
    <p><button class="row exit"><span class="mk">Esc</span> Return</button></p>`,
    (e) => {
      if (MODS.includes(e.key)) return;
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      fromOpening === true ? showOpening() : closeScreen();
    });
  screenEl.scrollTop = 0;
  screenEl.onclick = (e) => { if (e.target.closest(".exit")) fromOpening === true ? showOpening() : closeScreen(); };
}

/* ====================================================== apply settings */

function applySettings() {
  const root = document.documentElement;
  root.dataset.phosphor = settings.phosphor;
  root.dataset.crt = settings.crt;
  root.dataset.size = settings.size;
  rulerWrap.hidden = !settings.ruler;
  fbarEl.hidden = !settings.fkeys;
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(root).getPropertyValue("--bg").trim() || "#03110a";
  view.dispatch({ effects: spellComp.reconfigure(spellExt()) });
  if (!prefix) closeMenu(true);
  requestAnimationFrame(layout);
}
function saveSettings() { store.set("settings", settings); applySettings(); }

/* =============================================================== start */

applySettings();
updateCounts();
new ResizeObserver(() => layout()).observe(editorEl);
document.fonts?.ready.then(() => { view.requestMeasure(); requestAnimationFrame(layout); });
view.focus();
msg(matchMedia("(pointer: coarse)").matches ? "ESC = MENU" : "ESC  MAIN MENU    F1  HELP", 6000);
if (cur.name) idb.get("h:" + cur.name).then((h) => { if (h) cur.handle = h; });
navigator.storage?.persist?.().catch(() => {});
document.addEventListener("visibilitychange", () => { if (document.hidden) autosave(); });
window.addEventListener("pagehide", autosave);

// Installed on a computer, .md files can open straight into Lodestar.
if ("launchQueue" in window) {
  window.launchQueue.setConsumer(async (p) => {
    const h = p.files?.[0]; if (!h) return;
    const file = await h.getFile();
    const ex = lib.find(cleanName(file.name));
    const name = ex ? ex.name : uniqueName(file.name);
    lib.write(name, await file.text());
    idb.set("h:" + name, h);
    openDoc(name);
  });
}

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
