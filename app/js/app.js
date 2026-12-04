// PDsteF – modulo principale: visualizzatore, stato del documento, barra strumenti.
import { pdfjsLib, PDFLib, viewerLib, loadPdf, closePdf, renderPageToCanvas, pageText } from "./lib.js";
import { t, applyI18n, toast, modal, guard, el, progress, alertBox, confirmBox, getLang, setLang, baseName } from "./ui.js";
import { pickFiles, saveBytes, onLaunchFiles, addRecent, listRecent, clearRecent, filesToEntries, isTauri } from "./platform.js";
import { pickRects } from "./placer.js";
import { registerTools } from "./tools/index.js";
import { initComments } from "./comments.js";

const { EventBus, PDFLinkService, PDFFindController, PDFViewer, ScrollMode, SpreadMode } = viewerLib;
const { AnnotationEditorType: AET, AnnotationEditorParamsType: AEP } = pdfjsLib;

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

// ---------------------------------------------------------------- stato
const state = {
  name: null, // nome file
  bytes: null, // byte attualmente caricati in pdf.js
  target: null, // dove salvare con "Salva" (handle FS Access o percorso Tauri)
  pdfDoc: null,
  dirty: false,
  undo: [],
  redo: [],
  editorMode: AET.NONE,
};
const MAX_UNDO = 15;

// ---------------------------------------------------------------- viewer
const container = $("#viewerContainer");
const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: 2 /* _blank */ });
const findController = new PDFFindController({ eventBus, linkService });
const viewer = new PDFViewer({
  container,
  viewer: $("#viewer"),
  eventBus,
  linkService,
  findController,
  imageResourcesPath: "vendor/pdfjs/web/images/",
  annotationEditorMode: AET.NONE,
  annotationEditorHighlightColors: "yellow=#FFFF98,green=#53FFBC,blue=#80EBFF,pink=#FFCBE6,red=#FF4F5F",
  enableHighlightFloatingButton: true,
});
linkService.setViewer(viewer);

// ---------------------------------------------------------------- caricamento
function askPassword(update, reason, cancel) {
  modal({
    title: "Password required",
    intro: reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? "Wrong password, try again." : "This document is protected. Enter the password to open it.",
    fields: [{ name: "pw", label: "Password", type: "password", required: true, autofocus: true }],
  }).then((v) => {
    if (!v) return cancel();
    state.password = v.pw;
    update(v.pw);
  });
}

/** Carica dei byte nel visualizzatore. keepView mantiene pagina e zoom correnti. */
async function loadBytes(bytes, { keepView = false } = {}) {
  const view = keepView && state.pdfDoc ? { page: viewer.currentPageNumber, scale: viewer.currentScaleValue, scroll: container.scrollTop } : null;
  let pdfDoc;
  state.password = "";
  try {
    pdfDoc = await loadPdf(bytes, { onPassword: askPassword });
  } catch (e) {
    if (e?.name === "PasswordException") return false;
    throw e;
  }
  const old = state.pdfDoc;
  state.pdfDoc = pdfDoc;
  state.bytes = bytes;
  await setEditorMode(AET.NONE, { silent: true });
  viewer.setDocument(pdfDoc);
  linkService.setDocument(pdfDoc, null);
  pdfDoc.annotationStorage.onSetModified = () => markDirty(true);
  if (view) {
    eventBus.on("pagesinit", function restore() {
      eventBus.off("pagesinit", restore);
      viewer.currentScaleValue = view.scale;
      viewer.currentPageNumber = Math.min(view.page, pdfDoc.numPages);
      container.scrollTop = view.scroll;
    });
  } else {
    eventBus.on("pagesinit", function init() {
      eventBus.off("pagesinit", init);
      viewer.currentScaleValue = localStorage.getItem("pdstef.zoom") || "auto";
    });
  }
  closePdf(old);
  document.body.classList.add("has-doc");
  showHome(false);
  $("#numPages").textContent = pdfDoc.numPages;
  $("#pageNumber").max = pdfDoc.numPages;
  buildThumbnails();
  buildOutline();
  updateTitle();
  return true;
}

async function openDocument(entry) {
  if (state.dirty && !(await confirmDiscard())) return;
  const ok = await loadBytes(entry.bytes);
  if (!ok) return;
  state.name = entry.name;
  state.target = entry.handle || entry.path ? { name: entry.name, handle: entry.handle, path: entry.path } : null;
  state.undo = [];
  state.redo = [];
  markDirty(false);
  addRecent(entry.name, entry.bytes);
  state.signWarned = false;
  if (hasSignatures(entry.bytes)) import("./tools/pades.js").then((m) => m.signatureNotice(app));
}

/** Il file contiene firme digitali? (controllo veloce sul testo grezzo) */
function hasSignatures(bytes) {
  const s = new TextDecoder("latin1").decode(bytes);
  return s.includes("/ByteRange") && /\/Type\s*\/Sig\b|\/SubFilter/.test(s);
}

/** Chiude il documento corrente e torna alla schermata iniziale. */
async function closeDocument() {
  if (!state.pdfDoc) return showHome(true);
  if (state.dirty && !(await confirmDiscard())) return;
  await setEditorMode(AET.NONE, { silent: true });
  if (speaking) await readAloud(); // ferma la lettura ad alta voce
  const old = state.pdfDoc;
  viewer.setDocument(null);
  linkService.setDocument(null, null);
  closePdf(old);
  Object.assign(state, { name: null, bytes: null, target: null, pdfDoc: null, password: "", undo: [], redo: [] });
  thumbObserver?.disconnect();
  $("#thumbs").textContent = "";
  $("#outline").textContent = "";
  $("#searchInput").value = "";
  showMatches(null);
  document.body.classList.remove("has-doc");
  markDirty(false);
  updateUndoButtons();
  showHome(true);
}

/** Mostra/nasconde la schermata iniziale senza chiudere il documento aperto. */
function showHome(on) {
  document.body.classList.toggle("show-home", on && !!state.pdfDoc);
  container.inert = !!(on && state.pdfDoc); // niente focus da tastiera sui campi nascosti
  $("#resumeWrap").hidden = !(on && state.pdfDoc);
  if (state.name) $("#resumeName").textContent = (state.dirty ? "● " : "") + state.name;
  if (on) {
    renderRecent();
    $("#btnOpenWelcome").focus();
  } else if (state.pdfDoc) container.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- menu dell'applicazione (logo)
function setupAppMenu() {
  const btn = $("#btnBrand");
  const menu = $("#appMenu");
  const items = () => [...menu.querySelectorAll("[role=menuitem]:not(:disabled)")];
  const open = () => {
    menu.querySelectorAll(".needs-doc-item").forEach((b) => (b.disabled = !state.pdfDoc));
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    items()[0]?.focus();
  };
  const close = (refocus = true) => {
    if (menu.hidden) return;
    menu.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    if (refocus) btn.focus();
  };
  btn.addEventListener("click", () => (menu.hidden ? open() : close()));
  document.addEventListener("pointerdown", (e) => {
    if (!menu.hidden && !e.target.closest?.(".brand-wrap")) close(false);
  });
  menu.addEventListener("keydown", (e) => {
    const list = items();
    const i = list.indexOf(document.activeElement);
    if (e.key === "ArrowDown") (e.preventDefault(), list[(i + 1) % list.length].focus());
    else if (e.key === "ArrowUp") (e.preventDefault(), list[(i - 1 + list.length) % list.length].focus());
    else if (e.key === "Home") (e.preventDefault(), list[0].focus());
    else if (e.key === "End") (e.preventDefault(), list[list.length - 1].focus());
    else if (e.key === "Escape" || e.key === "Tab") close(e.key === "Escape");
  });
  const actions = {
    home: () => showHome(true),
    open: openPicker,
    save: () => save(false),
    saveAs: () => save(true),
    print: printDoc,
    props: showProperties,
    close: closeDocument,
    theme: () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"),
    about: showAbout,
  };
  menu.querySelectorAll("[data-menu]").forEach((b) =>
    b.addEventListener("click", () => {
      close(false);
      guard(actions[b.dataset.menu]);
    })
  );
}

function showAbout() {
  const body = el(
    "div",
    { class: "about" },
    el("img", { src: "icons/icon.svg", alt: "", width: 64, height: 64 }),
    el("p", {}, el("strong", {}, "PDsteF"), " " + VERSION),
    el("p", {}, t("Free, open-source PDF reader and editor. Your files never leave your device.")),
    el("p", { class: "muted" }, t("MIT License. Built with PDF.js (Apache-2.0), pdf-lib (MIT), tesseract.js (Apache-2.0) and Tauri.")),
    el("p", { class: "muted" }, t("Rendering engine: PDF.js {v}", { v: pdfjsLib.version }))
  );
  return modal({ title: "About PDsteF", body, cancelText: null, okText: "Close" });
}
const VERSION = "0.1.0";

async function confirmDiscard() {
  return (await modal({ title: "Unsaved changes", intro: "The current document has unsaved changes. Discard them?", okText: "Discard" })) !== null;
}

/** Byte del documento comprensivi di moduli compilati e annotazioni create con l'editor. */
async function getCurrentBytes() {
  if (!state.pdfDoc) throw new Error(t("No document open"));
  await commitEditors();
  if (state.pdfDoc.annotationStorage.size > 0) return await state.pdfDoc.saveDocument();
  return state.bytes;
}

async function commitEditors() {
  if (state.editorMode !== AET.NONE) await setEditorMode(AET.NONE);
}

/**
 * Applica una modifica con pdf-lib e ricarica il documento.
 * fn(doc, PDFLib) può restituire dei byte già pronti (salvataggi speciali).
 */
async function applyEdit(fn, { label = "Edit", keepView = true } = {}) {
  const before = await getCurrentBytes();
  // le modifiche con pdf-lib riscrivono tutto il file: le firme digitali non varrebbero più
  if (!state.signWarned && hasSignatures(before)) {
    const ok = await confirmBox(t("Digitally signed document"), t("This change rewrites the file and the digital signatures will no longer be valid. Filling in form fields and adding comments do not invalidate them. Continue anyway?"), t("Continue"));
    if (!ok) return false;
    state.signWarned = true;
  }
  let doc;
  try {
    doc = await PDFLib.PDFDocument.load(before, { updateMetadata: false });
  } catch (e) {
    if (/encrypt/i.test(e.message)) throw new Error(t("The document is encrypted: remove the password first (Protect → Remove password)."));
    throw e;
  }
  const result = await fn(doc, PDFLib);
  if (result === false) return false;
  const after = result instanceof Uint8Array ? result : await doc.save({ useObjectStreams: true });
  pushUndo(before, label);
  await loadBytes(after, { keepView });
  markDirty(true);
  return true;
}

/** Sostituisce i byte del documento (con annullamento). */
async function replaceBytes(after, { label = "Edit", keepView = true } = {}) {
  const before = await getCurrentBytes();
  pushUndo(before, label);
  await loadBytes(after, { keepView });
  markDirty(true);
}

function pushUndo(bytes, label) {
  state.undo.push({ bytes, label });
  if (state.undo.length > MAX_UNDO) state.undo.shift();
  state.redo = [];
  updateUndoButtons();
}

async function undo() {
  if (state.editorMode !== AET.NONE) return eventBus.dispatch("editingaction", { source: null, name: "undo" });
  const step = state.undo.pop();
  if (!step) return;
  state.redo.push({ bytes: await getCurrentBytes(), label: step.label });
  await loadBytes(step.bytes, { keepView: true });
  markDirty(true);
  updateUndoButtons();
  toast(t("Undone: {what}", { what: t(step.label) }));
}
async function redo() {
  if (state.editorMode !== AET.NONE) return eventBus.dispatch("editingaction", { source: null, name: "redo" });
  const step = state.redo.pop();
  if (!step) return;
  state.undo.push({ bytes: await getCurrentBytes(), label: step.label });
  await loadBytes(step.bytes, { keepView: true });
  markDirty(true);
  updateUndoButtons();
}
function updateUndoButtons() {
  $("#btnUndo").disabled = !state.undo.length && state.editorMode === AET.NONE;
  $("#btnRedo").disabled = !state.redo.length && state.editorMode === AET.NONE;
}

function markDirty(v) {
  state.dirty = v;
  updateTitle();
}
function updateTitle() {
  const name = state.name || "PDsteF";
  document.title = (state.dirty ? "● " : "") + (state.name ? `${name} – PDsteF` : "PDsteF");
  $("#docName").textContent = state.name ? (state.dirty ? "● " : "") + state.name : "";
}

async function save(as = false) {
  if (!state.pdfDoc) return;
  const bytes = await getCurrentBytes();
  const target = await saveBytes(bytes, state.target?.name || state.name || "document.pdf", { target: as ? null : state.target });
  if (!target) return;
  if (target.handle || target.path) state.target = target;
  state.name = target.name;
  markDirty(false);
  addRecent(state.name, bytes);
  toast(t("Saved: {name}", { name: target.name }), "success");
}

// ---------------------------------------------------------------- editor di annotazioni (pdf.js)
async function setEditorMode(mode, { silent = false } = {}) {
  state.editorMode = mode;
  if (state.pdfDoc) {
    try {
      viewer.annotationEditorMode = { mode };
    } catch (e) {
      if (!silent) console.warn(e);
    }
  }
  $$("[data-editor]").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.editor === mode)));
  document.body.dataset.editor = mode;
  updateEditorParams();
  updateUndoButtons();
}

// I parametri (colore, spessore) vanno inviati quando l'editor della modalità è davvero attivo.
eventBus.on("annotationeditormodechanged", () => updateEditorParams());

const EDITOR_PARAMS = {
  [AET.FREETEXT]: { color: AEP.FREETEXT_COLOR, size: AEP.FREETEXT_SIZE, sizeRange: [6, 72, 14] },
  [AET.INK]: { color: AEP.INK_COLOR, size: AEP.INK_THICKNESS, opacity: AEP.INK_OPACITY, sizeRange: [1, 20, 2] },
  [AET.HIGHLIGHT]: { color: AEP.HIGHLIGHT_COLOR, size: AEP.HIGHLIGHT_THICKNESS, sizeRange: [8, 24, 12] },
};
function updateEditorParams() {
  const p = EDITOR_PARAMS[state.editorMode];
  $("#editorParams").hidden = !p;
  if (!p) return;
  const size = $("#edSize");
  [size.min, size.max] = p.sizeRange;
  const saved = localStorage.getItem(`pdstef.ed.${state.editorMode}.size`);
  size.value = saved || p.sizeRange[2];
  $("#edColor").value = localStorage.getItem(`pdstef.ed.${state.editorMode}.color`) || (state.editorMode === AET.HIGHLIGHT ? "#ffff98" : state.editorMode === AET.INK ? "#e01b24" : "#000000");
  $("#edOpacityWrap").hidden = !p.opacity;
  pushEditorParam("color");
  pushEditorParam("size");
}
function pushEditorParam(which) {
  const p = EDITOR_PARAMS[state.editorMode];
  if (!p || !p[which]) return;
  let value;
  if (which === "color") value = $("#edColor").value;
  else if (which === "size") value = +$("#edSize").value;
  else value = +$("#edOpacity").value / 100;
  if (which !== "opacity") localStorage.setItem(`pdstef.ed.${state.editorMode}.${which}`, value);
  eventBus.dispatch("switchannotationeditorparams", { source: null, type: p[which], value });
}

// ---------------------------------------------------------------- miniature
let thumbObserver = null;
function buildThumbnails() {
  const list = $("#thumbs");
  list.textContent = "";
  thumbObserver?.disconnect();
  const doc = state.pdfDoc;
  thumbObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting || e.target.dataset.done) continue;
        e.target.dataset.done = "1";
        const n = +e.target.dataset.page;
        doc.getPage(n).then((page) => {
          if (doc !== state.pdfDoc) return;
          const vp = page.getViewport({ scale: 1 });
          renderPageToCanvas(doc, n, 160 / vp.width).then(({ canvas }) => e.target.querySelector(".thumb-img").replaceChildren(canvas)).catch(() => {});
        });
      }
    },
    { root: list, rootMargin: "300px" }
  );
  for (let n = 1; n <= doc.numPages; n++) {
    const item = el("button", { class: "thumb", "data-page": n, onclick: () => (viewer.currentPageNumber = n) }, el("div", { class: "thumb-img" }), el("span", {}, n));
    list.append(item);
    thumbObserver.observe(item);
  }
  highlightThumb(1);
}
function highlightThumb(n) {
  $$("#thumbs .thumb.current").forEach((x) => x.classList.remove("current"));
  const cur = $(`#thumbs .thumb[data-page="${n}"]`);
  if (cur) {
    cur.classList.add("current");
    if (!$("#sidebar").hidden) cur.scrollIntoView({ block: "nearest" });
  }
}

// ---------------------------------------------------------------- segnalibri
async function buildOutline() {
  const box = $("#outline");
  box.textContent = "";
  const outline = await state.pdfDoc.getOutline();
  if (!outline?.length) {
    box.append(el("p", { class: "empty" }, t("This document has no bookmarks.")));
    return;
  }
  const build = (items) =>
    el(
      "ul",
      {},
      items.map((it) => {
        const a = el("a", { href: "#", style: `${it.bold ? "font-weight:600;" : ""}${it.italic ? "font-style:italic;" : ""}` }, it.title);
        a.addEventListener("click", (e) => {
          e.preventDefault();
          if (it.dest) linkService.goToDestination(it.dest);
          else if (it.url) window.open(it.url, "_blank", "noopener");
        });
        const li = el("li", {}, a);
        if (it.items?.length) li.append(build(it.items));
        return li;
      })
    );
  box.append(build(outline));
}

// ---------------------------------------------------------------- ricerca
function find(type = "again", previous = false) {
  const query = $("#searchInput").value;
  if (!query) return;
  eventBus.dispatch("find", {
    source: null,
    type,
    query,
    caseSensitive: $("#searchCase").checked,
    entireWord: $("#searchWord").checked,
    highlightAll: true,
    findPrevious: previous,
    matchDiacritics: false,
  });
}
eventBus.on("updatefindmatchescount", ({ matchesCount }) => showMatches(matchesCount));
eventBus.on("updatefindcontrolstate", ({ matchesCount, state: st }) => {
  showMatches(matchesCount);
  $("#searchInput").classList.toggle("notfound", st === 1);
});
function showMatches(m) {
  $("#searchCount").textContent = m && m.total ? `${m.current}/${m.total}` : $("#searchInput").value ? "0" : "";
}

// ---------------------------------------------------------------- zoom e navigazione
eventBus.on("pagechanging", ({ pageNumber }) => {
  $("#pageNumber").value = pageNumber;
  highlightThumb(pageNumber);
});
eventBus.on("scalechanging", ({ scale, presetValue }) => {
  const sel = $("#zoomSelect");
  const custom = sel.querySelector("option[data-custom]");
  if (presetValue && [...sel.options].some((o) => o.value === presetValue)) {
    sel.value = presetValue;
  } else {
    custom.value = String(scale);
    custom.textContent = Math.round(scale * 100) + "%";
    sel.value = custom.value;
  }
});
function zoom(dir) {
  if (!state.pdfDoc) return;
  if (dir > 0) viewer.increaseScale();
  else viewer.decreaseScale();
}
container.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey || !state.pdfDoc) return;
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1 : -1);
  },
  { passive: false }
);

// ---------------------------------------------------------------- stampa
async function printDoc() {
  if (!state.pdfDoc) return;
  await commitEditors();
  const doc = state.pdfDoc;
  const box = $("#printContainer");
  box.textContent = "";
  const pr = progress("Preparing print");
  const urls = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      pr.set((n - 1) / doc.numPages, t("Page {n} of {total}", { n, total: doc.numPages }));
      const { canvas } = await renderPageToCanvas(doc, n, 150 / 72, { forPrint: true });
      const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.92));
      const url = URL.createObjectURL(blob);
      urls.push(url);
      box.append(el("div", { class: "print-page" }, el("img", { src: url })));
    }
  } finally {
    pr.close();
  }
  await Promise.all([...box.querySelectorAll("img")].map((i) => i.decode().catch(() => {})));
  window.print();
  setTimeout(() => {
    box.textContent = "";
    urls.forEach(URL.revokeObjectURL);
  }, 1000);
}

// ---------------------------------------------------------------- proprietà
async function showProperties() {
  const doc = state.pdfDoc;
  if (!doc) return;
  const { info } = await doc.getMetadata();
  const page = await doc.getPage(viewer.currentPageNumber);
  const [, , w, h] = page.view;
  const fmtDate = (d) => {
    const dt = pdfjsLib.PDFDateString.toDateObject(d);
    return dt ? dt.toLocaleString(getLang()) : d || "–";
  };
  const rows = [
    ["File", state.name],
    ["Size", `${(state.bytes.length / 1024).toFixed(1)} KB`],
    ["Title", info.Title],
    ["Author", info.Author],
    ["Subject", info.Subject],
    ["Keywords", info.Keywords],
    ["Created", fmtDate(info.CreationDate)],
    ["Modified", fmtDate(info.ModDate)],
    ["Application", info.Creator],
    ["PDF producer", info.Producer],
    ["PDF version", info.PDFFormatVersion],
    ["Pages", doc.numPages],
    ["Page size", `${((w / 72) * 25.4).toFixed(0)} × ${((h / 72) * 25.4).toFixed(0)} mm (${Math.round(w)} × ${Math.round(h)} pt)`],
    ["Tagged (accessible)", (await doc.getMarkInfo())?.Marked ? t("Yes") : t("No")],
    ["Forms", info.IsAcroFormPresent ? "AcroForm" : info.IsXFAPresent ? "XFA" : t("No")],
  ];
  const table = el("table", { class: "props" }, rows.map(([k, v]) => el("tr", {}, el("th", {}, t(k)), el("td", {}, v == null || v === "" ? "–" : String(v)))));
  await modal({ title: "Document properties", body: table, cancelText: null });
}

// ---------------------------------------------------------------- lettura ad alta voce
let speaking = false;
async function readAloud() {
  if (!("speechSynthesis" in window)) return toast(t("Speech synthesis is not available on this system."), "error");
  if (speaking) {
    speechSynthesis.cancel();
    speaking = false;
    $("#btnRead").setAttribute("aria-pressed", "false");
    return;
  }
  speaking = true;
  $("#btnRead").setAttribute("aria-pressed", "true");
  const doc = state.pdfDoc;
  for (let n = viewer.currentPageNumber; n <= doc.numPages && speaking; n++) {
    viewer.currentPageNumber = n;
    const text = (await pageText(doc, n)).replace(/\s+/g, " ").trim();
    if (!text) continue;
    // Spezza in frasi: alcune piattaforme troncano gli enunciati lunghi.
    for (const chunk of text.match(/[^.!?]{1,220}[.!?]?/g) || []) {
      if (!speaking) break;
      await new Promise((res) => {
        const u = new SpeechSynthesisUtterance(chunk);
        u.lang = getLang() === "it" ? "it-IT" : navigator.language;
        u.onend = u.onerror = res;
        speechSynthesis.speak(u);
      });
    }
  }
  speaking = false;
  $("#btnRead").setAttribute("aria-pressed", "false");
}

// ---------------------------------------------------------------- presentazione
async function presentation() {
  if (!state.pdfDoc) return;
  const prev = { scroll: viewer.scrollMode, spread: viewer.spreadMode, scale: viewer.currentScaleValue };
  await container.requestFullscreen?.();
  document.body.classList.add("presenting");
  viewer.scrollMode = ScrollMode.PAGE;
  viewer.spreadMode = SpreadMode.NONE;
  viewer.currentScaleValue = "page-fit";
  const onExit = () => {
    if (document.fullscreenElement) return;
    document.removeEventListener("fullscreenchange", onExit);
    document.body.classList.remove("presenting");
    viewer.scrollMode = prev.scroll;
    viewer.spreadMode = prev.spread;
    viewer.currentScaleValue = prev.scale;
  };
  document.addEventListener("fullscreenchange", onExit);
}

// ---------------------------------------------------------------- schermata iniziale
async function renderRecent() {
  const box = $("#recentList");
  box.textContent = "";
  const items = await listRecent();
  $("#recentWrap").hidden = !items.length;
  for (const r of items) {
    box.append(
      el(
        "li",
        {},
        el("button", { class: "link", onclick: () => guard(() => openDocument({ name: r.name, bytes: r.bytes })) }, r.name),
        el("small", {}, `${new Date(r.date).toLocaleDateString(getLang())} · ${(r.size / 1024).toFixed(0)} KB`)
      )
    );
  }
}

// ---------------------------------------------------------------- tema
function applyTheme(theme) {
  const root = document.documentElement;
  if (root.dataset.theme && root.dataset.theme !== theme) {
    // transizione morbida dei colori solo durante il cambio, non durante l'uso normale
    root.classList.add("theme-anim");
    clearTimeout(applyTheme.timer);
    applyTheme.timer = setTimeout(() => root.classList.remove("theme-anim"), 400);
  }
  root.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#171a20" : "#ffffff");
  localStorage.setItem("pdstef.theme", theme);
}

// ---------------------------------------------------------------- API per gli strumenti
export const app = {
  state,
  viewer,
  eventBus,
  linkService,
  PDFLib,
  pdfjsLib,
  get pdfDoc() {
    return state.pdfDoc;
  },
  get numPages() {
    return state.pdfDoc?.numPages || 0;
  },
  get currentPage() {
    return viewer.currentPageNumber;
  },
  get baseName() {
    return baseName(state.name);
  },
  requireDoc() {
    if (!state.pdfDoc) throw new Error(t("Open a PDF first."));
  },
  applyEdit,
  replaceBytes,
  getCurrentBytes,
  commitEditors,
  openDocument,
  loadBytes,
  setEditorMode,
  pickRects: (opts) => pickRects(app, opts),
  save,
  markDirty,
};

// ---------------------------------------------------------------- collegamento dell'interfaccia
function bind(id, fn) {
  const b = document.getElementById(id);
  if (b) b.addEventListener("click", () => guard(fn));
}

async function openPicker() {
  const [entry] = await pickFiles();
  if (entry) await openDocument(entry);
}

function setupUI() {
  applyI18n();
  applyTheme(localStorage.getItem("pdstef.theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  $("#langSelect").value = getLang();
  $("#langSelect").addEventListener("change", (e) => setLang(e.target.value));

  bind("btnOpen", openPicker);
  bind("btnResume", () => showHome(false));
  bind("btnCloseDoc", closeDocument);
  setupAppMenu();
  initComments(app);
  bind("btnOpenWelcome", openPicker);
  bind("btnSave", () => save(false));
  bind("btnSaveAs", () => save(true));
  bind("btnPrint", printDoc);
  bind("btnUndo", undo);
  bind("btnRedo", redo);
  bind("btnProps", showProperties);
  bind("btnRead", readAloud);
  bind("btnPresent", presentation);
  bind("btnTheme", () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
  bind("btnNight", () => {
    const on = document.body.classList.toggle("night");
    $("#btnNight").setAttribute("aria-pressed", String(on));
  });
  bind("btnSidebar", () => {
    $("#sidebar").hidden = !$("#sidebar").hidden;
    $("#btnSidebar").setAttribute("aria-pressed", String(!$("#sidebar").hidden));
  });
  bind("btnClearRecent", async () => {
    await clearRecent();
    renderRecent();
  });
  bind("btnPrev", () => viewer.previousPage());
  bind("btnNext", () => viewer.nextPage());
  bind("btnZoomIn", () => zoom(1));
  bind("btnZoomOut", () => zoom(-1));
  bind("btnRotateCw", () => (viewer.pagesRotation = (viewer.pagesRotation + 90) % 360));
  bind("btnRotateCcw", () => (viewer.pagesRotation = (viewer.pagesRotation + 270) % 360));
  bind("btnFindNext", () => find("again", false));
  bind("btnFindPrev", () => find("again", true));
  bind("btnEditorDelete", () => eventBus.dispatch("editingaction", { source: null, name: "delete" }));

  $("#pageNumber").addEventListener("change", (e) => {
    const n = +e.target.value;
    if (n >= 1 && n <= state.pdfDoc?.numPages) viewer.currentPageNumber = n;
    else e.target.value = viewer.currentPageNumber;
  });
  $("#zoomSelect").addEventListener("change", (e) => {
    viewer.currentScaleValue = e.target.value;
    if (isNaN(+e.target.value)) localStorage.setItem("pdstef.zoom", e.target.value);
  });
  $("#scrollMode").addEventListener("change", (e) => (viewer.scrollMode = +e.target.value));
  $("#spreadMode").addEventListener("change", (e) => (viewer.spreadMode = +e.target.value));
  $("#searchInput").addEventListener("input", () => find("", false));
  $("#searchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") find("again", e.shiftKey);
    if (e.key === "Escape") {
      e.target.value = "";
      find("", false);
      showMatches(null);
    }
  });
  $("#searchCase").addEventListener("change", () => find("", false));
  $("#searchWord").addEventListener("change", () => find("", false));

  // Schede della barra multifunzione
  $$("#ribbonTabs [role=tab]").forEach((tab) =>
    tab.addEventListener("click", () => {
      $$("#ribbonTabs [role=tab]").forEach((x) => x.setAttribute("aria-selected", String(x === tab)));
      $$(".ribbon-panel").forEach((p) => (p.hidden = p.id !== tab.getAttribute("aria-controls")));
      if (tab.dataset.panel !== "comment" && state.editorMode !== AET.NONE) guard(() => setEditorMode(AET.NONE));
    })
  );
  // Schede della barra laterale
  $$("#sidebarTabs [role=tab]").forEach((tab) =>
    tab.addEventListener("click", () => {
      $$("#sidebarTabs [role=tab]").forEach((x) => x.setAttribute("aria-selected", String(x === tab)));
      $$(".sidebar-panel").forEach((p) => (p.hidden = p.id !== tab.getAttribute("aria-controls")));
    })
  );

  // Strumenti di annotazione pdf.js
  $$("[data-editor]").forEach((b) =>
    b.addEventListener("click", () =>
      guard(async () => {
        app.requireDoc();
        const mode = +b.dataset.editor;
        await setEditorMode(state.editorMode === mode && mode !== AET.NONE ? AET.NONE : mode);
      })
    )
  );
  $("#edColor").addEventListener("input", () => pushEditorParam("color"));
  $("#edSize").addEventListener("input", () => pushEditorParam("size"));
  $("#edOpacity").addEventListener("input", () => pushEditorParam("opacity"));

  // Trascina e rilascia
  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    document.body.classList.add("dragging");
  });
  window.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget) document.body.classList.remove("dragging");
  });
  window.addEventListener("drop", (e) =>
    guard(async () => {
      e.preventDefault();
      document.body.classList.remove("dragging");
      const files = [...(e.dataTransfer?.files || [])];
      const pdf = files.find((f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf");
      if (pdf) await openDocument((await filesToEntries([pdf]))[0]);
      else if (files.some((f) => /\.(docx|xlsx)$/i.test(f.name))) await app.tools.officeToPdf(await filesToEntries([files.find((f) => /\.(docx|xlsx)$/i.test(f.name))]));
      else if (files.some((f) => f.type.startsWith("image/"))) app.tools.imagesToPdf(await filesToEntries(files.filter((f) => f.type.startsWith("image/"))));
    })
  );

  // Scorciatoie da tastiera
  window.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    const k = e.key.toLowerCase();
    if (mod && k === "o") return e.preventDefault(), guard(openPicker);
    if (mod && k === "s") return e.preventDefault(), guard(() => save(e.shiftKey));
    if (mod && k === "p") return e.preventDefault(), guard(printDoc);
    if (mod && k === "w" && state.pdfDoc) return e.preventDefault(), guard(closeDocument);
    if (e.altKey && k === "home") return e.preventDefault(), showHome(!document.body.classList.contains("show-home"));
    if (k === "escape" && document.body.classList.contains("show-home") && !document.querySelector("dialog[open]")) return showHome(false);
    if (mod && k === "f") return e.preventDefault(), $("#searchInput").focus(), $("#searchInput").select();
    if (inField || !state.pdfDoc) return;
    if (mod && (k === "+" || k === "=")) return e.preventDefault(), zoom(1);
    if (mod && k === "-") return e.preventDefault(), zoom(-1);
    if (mod && k === "0") return e.preventDefault(), (viewer.currentScaleValue = "page-width");
    if (state.editorMode === AET.NONE) {
      if (mod && k === "z" && !e.shiftKey) return e.preventDefault(), guard(undo);
      if (mod && (k === "y" || (k === "z" && e.shiftKey))) return e.preventDefault(), guard(redo);
      if (document.body.classList.contains("presenting") && (k === "arrowright" || k === " " || k === "pagedown")) return e.preventDefault(), viewer.nextPage();
      if (document.body.classList.contains("presenting") && (k === "arrowleft" || k === "pageup")) return e.preventDefault(), viewer.previousPage();
      if (k === "home") return e.preventDefault(), (viewer.currentPageNumber = 1);
      if (k === "end") return e.preventDefault(), (viewer.currentPageNumber = state.pdfDoc.numPages);
    }
    if (k === "escape" && state.editorMode !== AET.NONE) guard(() => setEditorMode(AET.NONE));
  });

  window.addEventListener("beforeunload", (e) => {
    if (state.dirty) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  window.addEventListener("afterprint", () => ($("#printContainer").textContent = ""));

  if (innerWidth < 900) {
    $("#sidebar").hidden = true;
    $("#btnSidebar").setAttribute("aria-pressed", "false");
  }
  registerTools(app);
  updateUndoButtons();
  renderRecent();
  onLaunchFiles((entry) => guard(() => openDocument(entry)));

  // Apertura da URL: ?file=https://... (solo stessa origine o CORS abilitato)
  const fileParam = new URLSearchParams(location.search).get("file");
  if (fileParam)
    guard(async () => {
      const res = await fetch(fileParam);
      if (!res.ok) throw new Error(res.statusText);
      await openDocument({ name: decodeURIComponent(fileParam.split("/").pop().split("?")[0]) || "document.pdf", bytes: new Uint8Array(await res.arrayBuffer()) });
    });

  if ("serviceWorker" in navigator && !isTauri && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  document.body.classList.add("ready");
}

setupUI();
