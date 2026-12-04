// Protezione: password e permessi, rimozione password, redazione (anche per ricerca), pulizia dati nascosti.
import { PDFLib, loadPdf, closePdf, viewportRect, renderPageToCanvas, canvasToBytes } from "../lib.js";
import { t, modal, toast, progress, alertBox } from "../ui.js";
import { saveBytes } from "../platform.js";
import { encryptDocument, decryptDocument } from "../pdfcrypt.js";
import { garbageCollect } from "./common.js";

const { PDFDocument, PDFName, PDFDict } = PDFLib;

// ------------------------------------------------------------------ password
export async function protect(app) {
  app.requireDoc();
  const v = await modal({
    title: "Protect with password",
    intro: "Encryption: AES-256. The protected copy opens in any PDF reader.",
    fields: [
      { name: "user", label: "Password to open the document", type: "password", autocomplete: "new-password" },
      { name: "user2", label: "Repeat password", type: "password", autocomplete: "new-password" },
      { name: "owner", label: "Permissions password (optional)", type: "password", autocomplete: "new-password", help: "Needed to change the restrictions below." },
      { name: "print", label: "Allow printing", type: "checkbox", value: true },
      { name: "copy", label: "Allow copying text and images", type: "checkbox", value: true },
      { name: "modify", label: "Allow editing", type: "checkbox", value: true },
      { name: "annotate", label: "Allow comments and form filling", type: "checkbox", value: true },
      { name: "assemble", label: "Allow page assembly", type: "checkbox", value: true },
    ],
  });
  if (!v) return;
  if (v.user !== v.user2) return toast(t("The passwords do not match."), "error");
  if (!v.user && !v.owner) return toast(t("Enter at least one password."), "error");
  const bytes = await app.getCurrentBytes();
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const pr = progress("Encrypting");
  let out;
  try {
    await encryptDocument(doc, {
      userPassword: v.user,
      ownerPassword: v.owner,
      permissions: {
        print: v.print,
        printHigh: v.print,
        copy: v.copy,
        accessibility: true,
        modify: v.modify,
        annotate: v.annotate,
        fillForms: v.annotate,
        assemble: v.assemble,
      },
    });
    out = await doc.save({ useObjectStreams: false, updateFieldAppearances: false, addDefaultPage: false });
  } finally {
    pr.close();
  }
  // Verifica: il file deve riaprirsi con la password.
  const check = await loadPdf(out, { onPassword: (update) => update(v.user || v.owner) });
  await closePdf(check);
  const saved = await saveBytes(out, `${app.baseName}-${t("protected")}.pdf`);
  if (saved) toast(t("Protected copy saved."), "success");
}

export async function removePassword(app) {
  app.requireDoc();
  const pdf = app.pdfDoc;
  const encrypted = (bytes) => /\/Encrypt\s+\d+\s+\d+\s+R/.test(new TextDecoder("latin1").decode(bytes));
  if (!encrypted(app.state.bytes)) return alertBox("Remove password", "This document is not protected.");
  let password = app.state.password || "";
  // pdf.js ricostruisce il file (scompattando gli object stream) mantenendo la stessa cifratura;
  // poi pdf-lib + decryptDocument tolgono la cifratura.
  let source = app.state.bytes;
  try {
    const normalized = await pdf.extractPages([{ document: null }]);
    if (normalized?.length) source = normalized;
  } catch (e) {
    console.warn("extractPages", e);
  }
  let doc;
  for (let attempt = 0; attempt < 3; attempt++) {
    doc = await PDFDocument.load(source, { ignoreEncryption: true, updateMetadata: false });
    if (await decryptDocument(doc, password)) break;
    const v = await modal({
      title: "Remove password",
      intro: attempt ? "Wrong password, try again." : "Enter the document password (the permissions password also works).",
      fields: [{ name: "pw", label: "Password", type: "password", required: true }],
    });
    if (!v) return;
    password = v.pw;
    doc = null;
  }
  if (!doc) return;
  const out = await doc.save({ useObjectStreams: true });
  await app.replaceBytes(out, { label: "Remove password" });
  toast(t("Password removed. Save the document to keep the change."), "success");
}

// ------------------------------------------------------------------ redazione
const PATTERNS = {
  email: [/[\w.+-]+@[\w-]+\.[\w.-]+/g, "E-mail addresses"],
  phone: [/(?:\+\d{1,3}[\s.]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{3,4}/g, "Phone numbers"],
  iban: [/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/g, "IBAN"],
  cf: [/\b[A-Z]{6}\d{2}[A-Z]\d{2}[A-Z]\d{3}[A-Z]\b/gi, "Italian tax code"],
  card: [/\b(?:\d[ -]?){13,19}\b/g, "Credit card numbers"],
  date: [/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, "Dates"],
};

const measureCtx = document.createElement("canvas").getContext("2d");
function measure(text, family) {
  measureCtx.font = `100px ${family}`;
  return measureCtx.measureText(text).width;
}

/** Trova i rettangoli (coordinate PDF) delle occorrenze nel testo di una pagina. */
async function findRects(pdf, pageNumber, regexes) {
  const page = await pdf.getPage(pageNumber);
  const tc = await page.getTextContent();
  const rects = [];
  for (const it of tc.items) {
    if (!it.str) continue;
    const [a, b, c, d, e, f] = it.transform;
    const fontH = Math.hypot(c, d) || it.height || 10;
    for (const re of regexes) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(it.str))) {
        if (!m[0].length) {
          re.lastIndex++;
          continue;
        }
        // posizione proporzionale alla larghezza reale dei caratteri (font simile a quello del PDF)
        const font = tc.styles?.[it.fontName]?.fontFamily || "sans-serif";
        const full = measure(it.str, font) || 1;
        const s = measure(it.str.slice(0, m.index), font) / full;
        const en = measure(it.str.slice(0, m.index + m[0].length), font) / full;
        if (Math.abs(b) < 1e-3 && Math.abs(c) < 1e-3) {
          const x1 = e + it.width * s;
          const x2 = e + it.width * en;
          const dir = a >= 0 ? 1 : -1;
          rects.push([Math.min(x1, x2) - 2, f - fontH * 0.25 * dir - 1, Math.max(x1, x2) + 2, f + fontH * 0.9 * dir + 1]);
        } else {
          // testo ruotato: copre l'intero elemento
          const w = it.width, h = fontH;
          const pts = [[0, -0.25 * h], [w, -0.25 * h], [0, h], [w, h]].map(([x, y]) => {
            const ux = x / (Math.hypot(a, b) || 1), uy = y / (Math.hypot(c, d) || 1);
            return [a * ux + c * uy + e, b * ux + d * uy + f];
          });
          const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
          rects.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
        }
      }
    }
  }
  return rects.map(([x1, y1, x2, y2]) => [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
}

export async function redact(app, { search = false } = {}) {
  app.requireDoc();
  let initial = [];
  if (search) {
    const v = await modal({
      title: "Search and redact",
      fields: [
        { name: "terms", label: "Words or phrases (one per line)", type: "textarea", value: "" },
        { name: "case", label: "Match case", type: "checkbox", value: false },
        ...Object.entries(PATTERNS).map(([k, [, label]]) => ({ name: "p_" + k, label, type: "checkbox", value: false })),
      ],
    });
    if (!v) return;
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regexes = v.terms
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => new RegExp(esc(s), v.case ? "g" : "gi"));
    for (const [k, [re]] of Object.entries(PATTERNS)) if (v["p_" + k]) regexes.push(new RegExp(re.source, re.flags));
    if (!regexes.length) return;
    const pr = progress("Searching");
    try {
      for (let n = 1; n <= app.numPages; n++) {
        pr.set(n / app.numPages);
        for (const rect of await findRects(app.pdfDoc, n, regexes)) initial.push({ pageIndex: n - 1, rect });
      }
    } finally {
      pr.close();
    }
    if (!initial.length) return toast(t("No matches found."));
    toast(t("{n} matches marked. Review them, add more areas or press Apply.", { n: initial.length }), "info", 6000);
    app.viewer.currentPageNumber = initial[0].pageIndex + 1;
  }
  const marks = await app.pickRects({ title: "Mark the areas to redact", multi: true, color: "#000", fill: "rgba(0,0,0,.45)", initial });
  if (!marks) return;
  const ok = await modal({
    title: "Apply redaction",
    intro: "The marked content is removed permanently. The affected pages are converted to images (their text can no longer be selected; you can run OCR afterwards). This cannot be undone after saving.",
    fields: [
      { name: "dpi", label: "Quality (DPI)", type: "select", options: [["150", "150"], ["200", "200"], ["300", "300"]], value: "200" },
      { name: "color", label: "Box color", type: "color", value: "#000000" },
    ],
    okText: "Redact",
  });
  if (!ok) return;
  await rasterizePages(app, marks, { dpi: +ok.dpi, color: ok.color, label: "Redact" });
  toast(t("Redaction applied."), "success");
}

/**
 * Sostituisce le pagine coinvolte con un'immagine della pagina con i rettangoli coperti.
 * marks: [{pageIndex, rect}] (rect può mancare: rasterizza tutta la pagina).
 */
export async function rasterizePages(app, marks, { dpi = 200, color = "#000000", label = "Edit", jpeg = false, quality = 0.85 } = {}) {
  const bytes = await app.getCurrentBytes();
  const pdf = await loadPdf(bytes);
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const byPage = new Map();
  for (const m of marks) byPage.set(m.pageIndex, [...(byPage.get(m.pageIndex) || []), ...(m.rect ? [m.rect] : [])]);
  const pr = progress("Processing pages");
  try {
    let k = 0;
    for (const [pageIndex, rects] of [...byPage.entries()].sort((a, b) => a[0] - b[0])) {
      pr.set(k++ / byPage.size, t("Page {n}", { n: pageIndex + 1 }));
      const { canvas, viewport } = await renderPageToCanvas(pdf, pageIndex + 1, dpi / 72);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = color;
      for (const r of rects) {
        const [x1, y1, x2, y2] = viewportRect(viewport, r);
        ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
      }
      const img = jpeg ? await doc.embedJpg(await canvasToBytes(canvas, "image/jpeg", quality)) : await doc.embedPng(await canvasToBytes(canvas, "image/png"));
      const w = (canvas.width * 72) / dpi;
      const h = (canvas.height * 72) / dpi;
      const fresh = doc.insertPage(pageIndex, [w, h]);
      fresh.drawImage(img, { x: 0, y: 0, width: w, height: h });
      // Le annotazioni sono già nell'immagine: vanno eliminate insieme alla pagina originale.
      // Svuota la pagina originale: se altri oggetti (segnalibri, link) la referenziano ancora,
      // il suo contenuto non deve sopravvivere nel file.
      const old = doc.getPage(pageIndex + 1).node;
      for (const k of ["Contents", "Annots", "Resources", "Thumb", "PieceInfo", "StructParents"]) old.delete(PDFName.of(k));
      doc.removePage(pageIndex + 1);
    }
  } finally {
    pr.close();
    closePdf(pdf);
  }
  // Indispensabile: senza questo i contenuti originali delle pagine resterebbero nel file come oggetti orfani.
  garbageCollect(doc);
  await app.replaceBytes(await doc.save({ useObjectStreams: true }), { label });
}

// ------------------------------------------------------------------ pulizia
export async function sanitize(app) {
  app.requireDoc();
  const v = await modal({
    title: "Remove hidden information",
    fields: [
      { name: "meta", label: "Metadata (author, title, application, dates)", type: "checkbox", value: true },
      { name: "js", label: "JavaScript and automatic actions", type: "checkbox", value: true },
      { name: "files", label: "Attached files", type: "checkbox", value: true },
      { name: "annots", label: "Comments and annotations", type: "checkbox", value: false },
      { name: "thumbs", label: "Embedded thumbnails and private application data", type: "checkbox", value: true },
    ],
  });
  if (!v) return;
  await app.applyEdit(
    (doc) => {
      const cat = doc.catalog;
      const N = (s) => PDFName.of(s);
      if (v.meta) {
        cat.delete(N("Metadata"));
        const info = doc.context.lookup(doc.context.trailerInfo.Info);
        if (info instanceof PDFDict) for (const k of info.keys()) info.delete(k);
      }
      const names = cat.lookup(N("Names"));
      if (v.js) {
        cat.delete(N("OpenAction"));
        cat.delete(N("AA"));
        if (names instanceof PDFDict) names.delete(N("JavaScript"));
      }
      if (v.files && names instanceof PDFDict) names.delete(N("EmbeddedFiles"));
      if (v.thumbs) cat.delete(N("PieceInfo"));
      for (const page of doc.getPages()) {
        if (v.js) page.node.delete(N("AA"));
        if (v.thumbs) {
          page.node.delete(N("Thumb"));
          page.node.delete(N("PieceInfo"));
        }
        if (v.annots || v.files || v.js) {
          const annots = page.node.Annots();
          if (!annots) continue;
          const keep = [];
          for (let i = 0; i < annots.size(); i++) {
            const a = doc.context.lookup(annots.get(i), PDFDict);
            const st = a?.get(N("Subtype"))?.toString();
            if (v.annots && st !== "/Widget" && st !== "/Link") continue;
            if (v.files && st === "/FileAttachment") continue;
            if (v.js) a?.delete(N("AA"));
            keep.push(annots.get(i));
          }
          page.node.set(N("Annots"), doc.context.obj(keep));
        }
      }
      garbageCollect(doc);
    },
    { label: "Remove hidden information" }
  );
  toast(t("Hidden information removed."), "success");
}
