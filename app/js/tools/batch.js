// Azioni in serie: la stessa operazione su molti PDF, risultato in un unico archivio ZIP.
import { t, el, modal, toast, progress } from "../ui.js";
import { pickFiles, saveBytes } from "../platform.js";
import { zipFiles } from "../zip.js";
import { encryptDocument } from "../pdfcrypt.js";
import { garbageCollect, winAnsiSafe } from "./common.js";
import { pdfaBytes } from "./pdfa.js";

const ACTIONS = {
  optimize: { label: "Optimize (lossless)", suffix: "opt" },
  watermark: { label: "Add text watermark", suffix: "watermark" },
  numbers: { label: "Add page numbers", suffix: "numbered" },
  rotate: { label: "Rotate all pages", suffix: "rotated" },
  flatten: { label: "Flatten forms", suffix: "flat" },
  sanitize: { label: "Remove hidden data", suffix: "clean" },
  metadata: { label: "Set author and title", suffix: "" },
  protect: { label: "Protect with password", suffix: "protected" },
  pdfa: { label: "Convert to PDF/A", suffix: "PDFA" },
};

/** Opzioni specifiche di ogni azione (campi della finestra). */
function optionFields(action) {
  switch (action) {
    case "watermark":
      return [
        { name: "text", label: "Text", value: t("CONFIDENTIAL"), required: true },
        { name: "opacity", label: "Opacity (%)", type: "range", min: 5, max: 100, value: 20 },
        { name: "color", label: "Color", type: "color", value: "#c8312b" },
      ];
    case "numbers":
      return [
        { name: "format", label: "Format", value: t("Page {n} of {N}"), help: "{n} = page number, {N} = total pages" },
        { name: "pos", label: "Position", type: "select", options: [["bc", "Bottom center"], ["br", "Bottom right"], ["tr", "Top right"]], value: "bc" },
        { name: "size", label: "Font size", type: "number", min: 6, max: 36, value: 10 },
      ];
    case "rotate":
      return [{ name: "angle", label: "Rotation", type: "select", options: [["90", "90° clockwise"], ["180", "180°"], ["270", "90° counter-clockwise"]], value: "90" }];
    case "metadata":
      return [
        { name: "author", label: "Author", value: localStorage.getItem("pdstef.author") || "" },
        { name: "titleFromName", label: "Use the file name as title", type: "checkbox", value: true },
      ];
    case "protect":
      return [
        { name: "pw", label: "Password to open", type: "password", required: true, minlength: 4 },
        { name: "noPrint", label: "Prevent printing", type: "checkbox", value: false },
        { name: "noCopy", label: "Prevent copying text", type: "checkbox", value: false },
      ];
    case "pdfa":
      return [{ name: "dpi", label: "Image quality for converted pages", type: "select", options: [["150", "150 DPI"], ["200", "200 DPI"], ["300", "300 DPI"]], value: "200" }];
    default:
      return [];
  }
}

/** Applica l'azione ai byte di un file e restituisce i nuovi byte. */
async function run(action, bytes, name, o, L, setProgress) {
  if (action === "pdfa") return pdfaBytes(bytes, L, { dpi: +o.dpi, title: name.replace(/\.pdf$/i, ""), author: o.author }, setProgress);
  const doc = await L.PDFDocument.load(bytes, { updateMetadata: false });
  const { PDFName, rgb, degrees, StandardFonts } = L;
  const N = (s) => PDFName.of(s);
  switch (action) {
    case "optimize":
      garbageCollect(doc);
      return doc.save({ useObjectStreams: true });
    case "watermark": {
      const font = await doc.embedFont(StandardFonts.HelveticaBold);
      const text = winAnsiSafe(font, o.text);
      const [r, g, b] = [1, 3, 5].map((k) => parseInt(o.color.slice(k, k + 2), 16) / 255);
      for (const page of doc.getPages()) {
        const { width, height } = page.getSize();
        const size = Math.min(width, height) / Math.max(4, text.length * 0.55);
        const w = font.widthOfTextAtSize(text, size);
        const ang = Math.atan2(height, width);
        page.drawText(text, {
          x: width / 2 - (Math.cos(ang) * w) / 2 + (Math.sin(ang) * size) / 3,
          y: height / 2 - (Math.sin(ang) * w) / 2 - (Math.cos(ang) * size) / 3,
          size, font, color: rgb(r, g, b), opacity: o.opacity / 100, rotate: degrees((ang * 180) / Math.PI),
        });
      }
      return doc.save({ useObjectStreams: true });
    }
    case "numbers": {
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const pages = doc.getPages();
      pages.forEach((page, i) => {
        const label = winAnsiSafe(font, o.format.replace(/\{n\}/g, i + 1).replace(/\{N\}/g, pages.length));
        const { width, height } = page.getSize();
        const w = font.widthOfTextAtSize(label, o.size);
        const x = o.pos === "bc" ? (width - w) / 2 : width - w - 36;
        const y = o.pos === "tr" ? height - 28 : 20;
        page.drawText(label, { x, y, size: o.size, font, color: rgb(0.2, 0.2, 0.2) });
      });
      return doc.save({ useObjectStreams: true });
    }
    case "rotate":
      for (const page of doc.getPages()) page.setRotation(degrees((page.getRotation().angle + +o.angle) % 360));
      return doc.save({ useObjectStreams: true });
    case "flatten":
      doc.getForm().flatten();
      return doc.save({ useObjectStreams: true });
    case "sanitize": {
      const cat = doc.catalog;
      for (const k of ["Metadata", "OpenAction", "AA", "PieceInfo"]) cat.delete(N(k));
      const names = cat.lookup(N("Names"));
      if (names) for (const k of ["JavaScript", "EmbeddedFiles"]) names.delete(N(k));
      for (const page of doc.getPages()) for (const k of ["AA", "PieceInfo", "Metadata"]) page.node.delete(N(k));
      for (const k of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer"]) doc.getInfoDict().delete(N(k));
      garbageCollect(doc);
      return doc.save({ useObjectStreams: true });
    }
    case "metadata":
      if (o.author) doc.setAuthor(o.author);
      if (o.titleFromName) doc.setTitle(name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " "), { showInWindowTitleBar: true });
      doc.setModificationDate(new Date());
      return doc.save({ useObjectStreams: true });
    case "protect":
      await encryptDocument(doc, { userPassword: o.pw, permissions: { print: !o.noPrint, printHigh: !o.noPrint, copy: !o.noCopy } });
      return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  }
  throw new Error("unknown action " + action);
}

/** preset (facoltativo): {action, files: [{name, bytes}], options} per saltare le scelte. */
export async function batch(app, preset = {}) {
  const pick = preset.action ? { action: preset.action } : await modal({
    title: "Batch processing",
    intro: "Apply the same action to many PDF files at once. The originals are not changed: the results are saved in a ZIP archive.",
    fields: [{ name: "action", label: "Action", type: "select", options: Object.entries(ACTIONS).map(([k, a]) => [k, a.label]), value: "optimize" }],
    okText: "Choose files…",
  });
  if (!pick) return;
  const action = pick.action;
  const files = preset.files || (await pickFiles({ multiple: true }));
  if (!files.length) return;
  const fields = optionFields(action);
  let o = {};
  if (preset.options) o = preset.options;
  else if (fields.length) {
    o = await modal({ title: ACTIONS[action].label, intro: t("{n} files selected.", { n: files.length }), fields, okText: "Start" });
    if (!o) return;
  }
  if (action === "pdfa") o.author = localStorage.getItem("pdstef.author") || "";

  const L = app.PDFLib;
  const results = [];
  const errors = [];
  const pr = progress("Batch processing");
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      pr.set(i / files.length, `${i + 1}/${files.length} · ${f.name}`);
      try {
        const out = await run(action, f.bytes, f.name, o, L, (x) => pr.set((i + x) / files.length));
        const suffix = ACTIONS[action].suffix;
        const outName = suffix ? f.name.replace(/(\.pdf)?$/i, `-${suffix}.pdf`) : f.name;
        results.push({ name: outName, data: out, before: f.bytes.length });
      } catch (e) {
        errors.push(`${f.name}: ${/encrypt/i.test(e.message) ? t("protected by password") : e.message}`);
      }
    }
  } finally {
    pr.close();
  }
  if (!results.length) throw new Error(t("No file could be processed.") + " " + errors.join("; "));
  // nomi unici nell'archivio
  const used = new Map();
  for (const r of results) {
    const n = used.get(r.name) || 0;
    used.set(r.name, n + 1);
    if (n) r.name = r.name.replace(/\.pdf$/i, ` (${n + 1}).pdf`);
  }
  if (results.length === 1) await saveBytes(results[0].data, results[0].name);
  else await saveBytes(zipFiles(results), `PDsteF-${ACTIONS[action].suffix || "batch"}.zip`, { mime: "application/zip" });

  const before = results.reduce((s, r) => s + r.before, 0);
  const after = results.reduce((s, r) => s + r.data.length, 0);
  const lines = [t("{n} files processed.", { n: results.length })];
  if (action === "optimize") lines.push(t("Total size: {a} → {b} ({p}%).", { a: kb(before), b: kb(after), p: Math.round((after / before - 1) * 100) }));
  if (errors.length) lines.push(t("Not processed:"), ...errors);
  await modal({ title: "Batch processing", body: el("div", { class: "batch-report" }, lines.map((l) => el("p", {}, l))), cancelText: null, okText: "Close" });
  if (!errors.length) toast(t("Done."), "success");
}

const kb = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
