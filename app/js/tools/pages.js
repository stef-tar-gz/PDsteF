// Organizzazione pagine: riordina, ruota, elimina, inserisci, unisci, dividi, estrai, ritaglia.
import { PDFLib, loadPdf, closePdf, renderPageToCanvas } from "../lib.js";
import { t, el, modal, toast, progress, parseRanges, baseName } from "../ui.js";
import { pickFiles, saveBytes } from "../platform.js";
import { zipFiles } from "../zip.js";

const { PDFDocument, degrees } = PDFLib;

// ------------------------------------------------------------------ vista "Organizza pagine"
export async function organize(app) {
  app.requireDoc();
  const bytes = await app.getCurrentBytes();
  const sources = [{ name: app.state.name, bytes, pdf: app.pdfDoc }];
  /** item: {src, index, rot, blank?: [w,h], id} */
  let items = [];
  for (let i = 0; i < app.numPages; i++) items.push({ src: 0, index: i, rot: 0, id: crypto.randomUUID() });
  const selected = new Set();
  let dragId = null;

  const grid = el("div", { class: "org-grid", role: "listbox", "aria-multiselectable": "true" });
  const info = el("span", { class: "org-info" });
  const view = el(
    "div",
    { class: "organizer", role: "dialog", "aria-label": t("Organize pages") },
    el(
      "div",
      { class: "org-toolbar" },
      el("strong", {}, t("Organize pages")),
      info,
      el("span", { class: "spacer" }),
      btn("Select all", () => {
        items.forEach((i) => selected.add(i.id));
        render();
      }),
      btn("Rotate left", () => rotateSel(-90)),
      btn("Rotate right", () => rotateSel(90)),
      btn("Delete", () => {
        if (!selected.size) return toast(t("Select at least one page."));
        items = items.filter((i) => !selected.has(i.id));
        selected.clear();
        render();
      }),
      btn("Duplicate", () => {
        const out = [];
        for (const it of items) {
          out.push(it);
          if (selected.has(it.id)) out.push({ ...it, id: crypto.randomUUID() });
        }
        items = out;
        render();
      }),
      btn("Insert blank page", () => insertAt(afterSel(), [{ src: -1, index: 0, rot: 0, blank: true, id: crypto.randomUUID() }])),
      btn("Insert from file…", async () => {
        const files = await pickFiles({ multiple: true });
        const at = afterSel();
        const add = [];
        for (const f of files) {
          const pdf = await loadPdf(f.bytes);
          sources.push({ name: f.name, bytes: f.bytes, pdf });
          for (let i = 0; i < pdf.numPages; i++) add.push({ src: sources.length - 1, index: i, rot: 0, id: crypto.randomUUID() });
        }
        insertAt(at, add);
      }),
      btn("Extract selected", async () => {
        if (!selected.size) return toast(t("Select at least one page."));
        const out = await build(items.filter((i) => selected.has(i.id)), true);
        await saveBytes(out, `${app.baseName}-${t("extract")}.pdf`);
      }),
      btn("Cancel", () => close(false)),
      btn("Apply", () => close(true), "primary")
    ),
    grid
  );
  document.body.append(view);
  document.body.classList.add("organizing");
  const thumbCache = new Map();

  function btn(label, fn, cls = "") {
    return el("button", { class: cls, onclick: () => Promise.resolve(fn()).catch((e) => toast(e.message, "error")) }, t(label));
  }
  function afterSel() {
    const idx = items.findLastIndex((i) => selected.has(i.id));
    return idx < 0 ? items.length : idx + 1;
  }
  function insertAt(pos, add) {
    items.splice(pos, 0, ...add);
    render();
  }
  function rotateSel(d) {
    const targets = selected.size ? items.filter((i) => selected.has(i.id)) : items;
    targets.forEach((i) => (i.rot = (i.rot + d + 360) % 360));
    render();
  }

  async function thumb(it) {
    const key = `${it.src}:${it.index}`;
    if (it.blank) return el("div", { class: "blank-page" });
    if (!thumbCache.has(key)) {
      const pdf = sources[it.src].pdf;
      const page = await pdf.getPage(it.index + 1);
      const vp = page.getViewport({ scale: 1 });
      thumbCache.set(key, renderPageToCanvas(pdf, it.index + 1, 150 / Math.max(vp.width, vp.height)).then(({ canvas }) => canvas.toDataURL("image/jpeg", 0.8)));
    }
    return el("img", { src: await thumbCache.get(key), alt: "" });
  }

  function render() {
    info.textContent = t("{n} pages", { n: items.length }) + (selected.size ? " · " + t("{n} selected", { n: selected.size }) : "");
    grid.textContent = "";
    items.forEach((it, pos) => {
      const holder = el("div", { class: "org-thumb", style: `transform: rotate(${it.rot}deg)` });
      thumb(it).then((img) => holder.append(img));
      const card = el(
        "div",
        {
          class: "org-card" + (selected.has(it.id) ? " selected" : ""),
          draggable: "true",
          role: "option",
          tabindex: "0",
          "aria-selected": String(selected.has(it.id)),
        },
        holder,
        el(
          "div",
          { class: "org-caption" },
          el("span", {}, `${pos + 1}` + (it.src > 0 ? ` · ${sources[it.src].name}` : it.blank ? ` · ${t("blank")}` : "")),
          el("button", { class: "icon", title: t("Rotate right"), onclick: (e) => (e.stopPropagation(), (it.rot = (it.rot + 90) % 360), render()) }, "↻"),
          el("button", { class: "icon", title: t("Delete"), onclick: (e) => (e.stopPropagation(), (items = items.filter((x) => x !== it)), selected.delete(it.id), render()) }, "✕")
        )
      );
      card.addEventListener("click", (e) => {
        if (!(e.ctrlKey || e.metaKey || e.shiftKey)) selected.clear();
        if (e.shiftKey && selected.size) {
          const last = items.findLastIndex((i) => selected.has(i.id));
          const [a, b] = [Math.min(last, pos), Math.max(last, pos)];
          for (let k = a; k <= b; k++) selected.add(items[k].id);
        } else if (selected.has(it.id)) selected.delete(it.id);
        else selected.add(it.id);
        render();
      });
      card.addEventListener("keydown", (e) => {
        if (e.key === " " || e.key === "Enter") card.click();
        if (e.key === "Delete") {
          items = items.filter((x) => x !== it);
          render();
        }
      });
      card.addEventListener("dragstart", (e) => {
        dragId = it.id;
        e.dataTransfer.effectAllowed = "move";
      });
      card.addEventListener("dragover", (e) => {
        e.preventDefault();
        card.classList.add("drop-target");
      });
      card.addEventListener("dragleave", () => card.classList.remove("drop-target"));
      card.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!dragId || dragId === it.id) return;
        const moving = selected.has(dragId) ? items.filter((i) => selected.has(i.id)) : items.filter((i) => i.id === dragId);
        const rest = items.filter((i) => !moving.includes(i));
        const target = rest.indexOf(it);
        rest.splice(target < 0 ? rest.length : target, 0, ...moving);
        items = rest;
        dragId = null;
        render();
      });
      grid.append(card);
    });
  }

  async function build(list, standalone) {
    const doc = standalone ? await PDFDocument.create() : await PDFDocument.load(bytes);
    const libSources = new Map();
    const getSrc = async (i) => {
      if (!libSources.has(i)) libSources.set(i, i === 0 && !standalone ? doc : await PDFDocument.load(sources[i].bytes));
      return libSources.get(i);
    };
    const original = standalone ? [] : doc.getPages();
    const used = new Set();
    const pages = [];
    const firstSize = original[0]?.getSize() || { width: 595.28, height: 841.89 };
    for (const it of list) {
      let page;
      if (it.blank) page = doc.addPage([firstSize.width, firstSize.height]);
      else if (it.src === 0 && !standalone && !used.has(it.index)) {
        page = original[it.index];
        used.add(it.index);
      } else {
        [page] = await doc.copyPages(await getSrc(it.src), [it.index]);
      }
      if (it.rot) page.setRotation(degrees((page.getRotation().angle + it.rot) % 360));
      pages.push(page);
    }
    // Ricostruisce l'albero delle pagine nell'ordine scelto.
    for (let i = doc.getPageCount() - 1; i >= 0; i--) doc.removePage(i);
    pages.forEach((p) => doc.addPage(p));
    return doc.save({ useObjectStreams: true });
  }

  async function close(apply) {
    if (apply) {
      if (!items.length) return toast(t("The document must have at least one page."), "error");
      const pr = progress("Applying changes");
      try {
        const out = await build(items, false);
        await app.replaceBytes(out, { label: "Organize pages" });
      } finally {
        pr.close();
      }
    }
    view.remove();
    document.body.classList.remove("organizing");
    for (const s of sources.slice(1)) closePdf(s.pdf);
  }
  render();
}

// ------------------------------------------------------------------ operazioni rapide
export async function rotatePages(app) {
  app.requireDoc();
  const v = await modal({
    title: "Rotate pages",
    fields: [
      { name: "pages", label: "Pages", value: "all", help: "E.g. 1-3, 5, 8-" },
      { name: "angle", label: "Rotation", type: "select", options: [["90", "90° clockwise"], ["180", "180°"], ["270", "90° counter-clockwise"]], value: "90" },
    ],
  });
  if (!v) return;
  await app.applyEdit(
    (doc) => {
      const pages = doc.getPages();
      for (const i of parseRanges(v.pages, pages.length)) pages[i].setRotation(degrees((pages[i].getRotation().angle + +v.angle) % 360));
    },
    { label: "Rotate pages" }
  );
}

export async function deletePages(app) {
  app.requireDoc();
  const v = await modal({ title: "Delete pages", fields: [{ name: "pages", label: "Pages to delete", value: String(app.currentPage), help: "E.g. 1-3, 5, 8-" }], okText: "Delete" });
  if (!v) return;
  await app.applyEdit(
    (doc) => {
      const idx = parseRanges(v.pages, doc.getPageCount());
      if (idx.length >= doc.getPageCount()) throw new Error(t("The document must have at least one page."));
      for (const i of idx.reverse()) doc.removePage(i);
    },
    { label: "Delete pages" }
  );
}

export async function insertBlank(app) {
  app.requireDoc();
  const v = await modal({
    title: "Insert blank page",
    fields: [
      { name: "after", label: "After page", type: "number", min: 0, max: app.numPages, value: app.currentPage, help: "0 = at the beginning" },
      { name: "size", label: "Size", type: "select", options: [["same", "Same as current page"], ["a4", "A4"], ["letter", "Letter"], ["a3", "A3"], ["a5", "A5"]], value: "same" },
      { name: "count", label: "Number of pages", type: "number", min: 1, max: 100, value: 1 },
    ],
  });
  if (!v) return;
  const sizes = { a4: [595.28, 841.89], letter: [612, 792], a3: [841.89, 1190.55], a5: [419.53, 595.28] };
  await app.applyEdit(
    (doc) => {
      const ref = doc.getPage(Math.max(0, Math.min(doc.getPageCount() - 1, v.after - 1))).getSize();
      const size = sizes[v.size] || [ref.width, ref.height];
      for (let k = 0; k < v.count; k++) doc.insertPage(Math.min(v.after, doc.getPageCount()) + k, size);
    },
    { label: "Insert blank page" }
  );
}

export async function mergeFiles(app) {
  const files = await pickFiles({ multiple: true });
  if (!files.length) return;
  if (!app.pdfDoc) {
    // Nessun documento aperto: il primo file diventa il documento base.
    await app.openDocument(files.shift());
    if (!files.length) return;
  }
  const v = await modal({
    title: "Combine files",
    intro: t("{n} files will be added.", { n: files.length }),
    fields: [{ name: "pos", label: "Position", type: "select", options: [["end", "At the end"], ["start", "At the beginning"], ["after", "After the current page"]], value: "end" }],
  });
  if (!v) return;
  await app.applyEdit(
    async (doc) => {
      let at = v.pos === "start" ? 0 : v.pos === "after" ? app.currentPage : doc.getPageCount();
      for (const f of files) {
        const src = await PDFDocument.load(f.bytes);
        const pages = await doc.copyPages(src, src.getPageIndices());
        for (const p of pages) doc.insertPage(at++, p);
      }
    },
    { label: "Combine files" }
  );
  toast(t("Files combined."), "success");
}

export async function splitDocument(app) {
  app.requireDoc();
  const v = await modal({
    title: "Split document",
    fields: [
      { name: "mode", label: "Split", type: "select", options: [["every", "Every N pages"], ["ranges", "By page ranges"], ["size", "By maximum file size (MB)"]], value: "every" },
      { name: "n", label: "N pages / MB", type: "number", min: 1, value: 1 },
      { name: "ranges", label: "Ranges (one file each)", value: "1-2; 3-", help: "Separate the files with ';'. E.g. 1-3; 4-10; 11-" },
    ],
  });
  if (!v) return;
  const bytes = await app.getCurrentBytes();
  const src = await PDFDocument.load(bytes);
  const total = src.getPageCount();
  let groups = [];
  if (v.mode === "every") for (let i = 0; i < total; i += v.n) groups.push([...Array(Math.min(v.n, total - i)).keys()].map((k) => k + i));
  else if (v.mode === "ranges") groups = v.ranges.split(";").map((r) => parseRanges(r, total)).filter((g) => g.length);
  const pr = progress("Splitting");
  const files = [];
  try {
    if (v.mode === "size") {
      const limit = v.n * 1024 * 1024;
      let cur = await PDFDocument.create();
      for (let i = 0; i < total; i++) {
        pr.set(i / total);
        const [p] = await cur.copyPages(src, [i]);
        cur.addPage(p);
        const size = (await cur.save()).length;
        if (size > limit && cur.getPageCount() > 1) {
          cur.removePage(cur.getPageCount() - 1);
          files.push(await cur.save());
          cur = await PDFDocument.create();
          const [p2] = await cur.copyPages(src, [i]);
          cur.addPage(p2);
        }
      }
      files.push(await cur.save());
    } else {
      for (const [k, g] of groups.entries()) {
        pr.set(k / groups.length);
        const out = await PDFDocument.create();
        (await out.copyPages(src, g)).forEach((p) => out.addPage(p));
        files.push(await out.save());
      }
    }
  } finally {
    pr.close();
  }
  const name = baseName(app.state.name);
  if (files.length === 1) return saveBytes(files[0], `${name}-1.pdf`);
  const zip = zipFiles(files.map((data, i) => ({ name: `${name}-${String(i + 1).padStart(3, "0")}.pdf`, data })));
  await saveBytes(zip, `${name}-split.zip`, { mime: "application/zip" });
  toast(t("{n} files created.", { n: files.length }), "success");
}

export async function extractPages(app) {
  app.requireDoc();
  const v = await modal({
    title: "Extract pages",
    fields: [
      { name: "pages", label: "Pages", value: String(app.currentPage), help: "E.g. 1-3, 5, 8-" },
      { name: "remove", label: "Delete the pages from the original after extracting", type: "checkbox", value: false },
    ],
  });
  if (!v) return;
  const bytes = await app.getCurrentBytes();
  const src = await PDFDocument.load(bytes);
  const idx = parseRanges(v.pages, src.getPageCount());
  const out = await PDFDocument.create();
  (await out.copyPages(src, idx)).forEach((p) => out.addPage(p));
  const saved = await saveBytes(await out.save(), `${app.baseName}-${t("pages")}.pdf`);
  if (saved && v.remove)
    await app.applyEdit(
      (doc) => {
        for (const i of [...idx].reverse()) doc.removePage(i);
      },
      { label: "Extract pages" }
    );
}

export async function cropPages(app) {
  app.requireDoc();
  const marks = await app.pickRects({ title: "Drag the area to keep" });
  if (!marks) return;
  const [{ rect }] = marks;
  const v = await modal({ title: "Crop pages", fields: [{ name: "pages", label: "Apply to pages", value: "all" }] });
  if (!v) return;
  await app.applyEdit(
    (doc) => {
      const pages = doc.getPages();
      for (const i of parseRanges(v.pages, pages.length)) pages[i].setCropBox(rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]);
    },
    { label: "Crop pages" }
  );
}

export async function reversePages(app) {
  app.requireDoc();
  await app.applyEdit(
    (doc) => {
      const pages = doc.getPages();
      for (let i = pages.length - 1; i >= 0; i--) doc.removePage(i);
      pages.reverse().forEach((p) => doc.addPage(p));
    },
    { label: "Reverse order" }
  );
}
