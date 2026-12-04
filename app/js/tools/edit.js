// Modifica: filigrana, intestazioni/piè di pagina/numeri/Bates, timbri, forme, immagini, coprenti, metadati, appiattimento.
import { PDFLib, canvasToBytes } from "../lib.js";
import { t, modal, toast, parseRanges, hexToRgb01, getLang } from "../ui.js";
import { pickFiles } from "../platform.js";
import { visualFrame, winAnsiSafe, FONTS, embedStd, embedAnyImage, drawImageInRect } from "./common.js";

const { rgb, degrees, PDFName, PDFDict, PDFArray, PDFNumber, PDFRef, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } = PDFLib;

// ------------------------------------------------------------------ filigrana
export async function watermark(app) {
  app.requireDoc();
  const v = await modal({
    title: "Watermark",
    fields: [
      { name: "kind", label: "Type", type: "select", options: [["text", "Text"], ["image", "Image"]], value: "text" },
      { name: "text", label: "Text", value: t("CONFIDENTIAL") },
      { name: "font", label: "Font", type: "select", options: FONTS, value: "HelveticaBold" },
      { name: "size", label: "Font size", type: "number", min: 6, max: 300, value: 64 },
      { name: "color", label: "Color", type: "color", value: "#d0021b" },
      { name: "opacity", label: "Opacity (%)", type: "range", min: 5, max: 100, value: 25 },
      { name: "angle", label: "Angle (degrees)", type: "number", min: -180, max: 180, value: 45 },
      { name: "scale", label: "Image width (% of page)", type: "range", min: 5, max: 100, value: 50 },
      { name: "pages", label: "Pages", value: "all" },
    ],
  });
  if (!v) return;
  let imgBytes = null;
  if (v.kind === "image") {
    const [f] = await pickFiles({ accept: "image/*" });
    if (!f) return;
    imgBytes = f;
  }
  await app.applyEdit(
    async (doc) => {
      const font = await embedStd(doc, v.font);
      const img = imgBytes ? await embedAnyImage(doc, imgBytes.bytes) : null;
      const [r, g, b] = hexToRgb01(v.color);
      const text = winAnsiSafe(font, v.text);
      const a = (v.angle * Math.PI) / 180;
      for (const i of parseRanges(v.pages, doc.getPageCount())) {
        const page = doc.getPage(i);
        const f = visualFrame(page);
        const [cx, cy] = [f.W / 2, f.H / 2];
        let w, h;
        if (img) {
          w = (f.W * v.scale) / 100;
          h = (w * img.height) / img.width;
        } else {
          w = font.widthOfTextAtSize(text, v.size);
          h = font.heightAtSize(v.size, { descender: false });
        }
        const ax = cx - (Math.cos(a) * w) / 2 + (Math.sin(a) * h) / 2;
        const ay = cy - (Math.sin(a) * w) / 2 - (Math.cos(a) * h) / 2;
        const [x, y] = f.map(ax, ay);
        const rotate = degrees(f.R + v.angle);
        if (img) page.drawImage(img, { x, y, width: w, height: h, rotate, opacity: v.opacity / 100 });
        else page.drawText(text, { x, y, size: v.size, font, color: rgb(r, g, b), rotate, opacity: v.opacity / 100 });
      }
    },
    { label: "Watermark" }
  );
}

// ------------------------------------------------------------------ intestazioni, piè di pagina, numeri, Bates
function expand(tpl, n, N, file) {
  const today = new Date().toLocaleDateString(getLang());
  return tpl
    .replace(/\{n:(\d+)\}/g, (_, d) => String(n).padStart(+d, "0"))
    .replace(/\{n\}/g, n)
    .replace(/\{N\}/g, N)
    .replace(/\{date\}/g, today)
    .replace(/\{file\}/g, file);
}

export async function headerFooter(app, preset = "numbers") {
  app.requireDoc();
  const presets = {
    numbers: { fc: t("Page {n} of {N}") },
    bates: { fr: "DOC-{n:6}" },
    header: { hl: "{file}", hr: "{date}" },
  };
  const p = presets[preset] || {};
  const v = await modal({
    title: "Header, footer and page numbers",
    intro: "Variables: {n} page number, {n:6} zero-padded number (Bates), {N} total pages, {date} today, {file} file name.",
    wide: true,
    fields: [
      { name: "hl", label: "Header left", value: p.hl || "" },
      { name: "hc", label: "Header center", value: p.hc || "" },
      { name: "hr", label: "Header right", value: p.hr || "" },
      { name: "fl", label: "Footer left", value: p.fl || "" },
      { name: "fc", label: "Footer center", value: p.fc || "" },
      { name: "fr", label: "Footer right", value: p.fr || "" },
      { name: "font", label: "Font", type: "select", options: FONTS, value: "Helvetica" },
      { name: "size", label: "Font size", type: "number", min: 5, max: 48, value: 10 },
      { name: "color", label: "Color", type: "color", value: "#000000" },
      { name: "margin", label: "Margin (pt)", type: "number", min: 0, max: 200, value: 24 },
      { name: "start", label: "First number", type: "number", min: 0, value: 1 },
      { name: "pages", label: "Pages", value: "all" },
    ],
  });
  if (!v) return;
  await app.applyEdit(
    async (doc) => {
      const font = await embedStd(doc, v.font);
      const color = rgb(...hexToRgb01(v.color));
      const idx = parseRanges(v.pages, doc.getPageCount());
      const N = idx.length + v.start - 1;
      const file = app.state.name || "";
      idx.forEach((i, k) => {
        const page = doc.getPage(i);
        const f = visualFrame(page);
        const n = k + v.start;
        const slots = [
          [v.hl, "l", f.H - v.margin - v.size],
          [v.hc, "c", f.H - v.margin - v.size],
          [v.hr, "r", f.H - v.margin - v.size],
          [v.fl, "l", v.margin],
          [v.fc, "c", v.margin],
          [v.fr, "r", v.margin],
        ];
        for (const [tpl, align, vy] of slots) {
          if (!tpl) continue;
          const text = winAnsiSafe(font, expand(tpl, n, N, file));
          const w = font.widthOfTextAtSize(text, v.size);
          const vx = align === "l" ? v.margin : align === "c" ? (f.W - w) / 2 : f.W - v.margin - w;
          const [x, y] = f.map(vx, vy);
          page.drawText(text, { x, y, size: v.size, font, color, rotate: f.rotate });
        }
      });
    },
    { label: "Header and footer" }
  );
}

// ------------------------------------------------------------------ timbri
const STAMPS = [
  ["APPROVED", "#1a7f37"],
  ["NOT APPROVED", "#c62828"],
  ["DRAFT", "#1d4ed8"],
  ["FINAL", "#1a7f37"],
  ["CONFIDENTIAL", "#c62828"],
  ["FOR COMMENT", "#7c3aed"],
  ["RECEIVED", "#1d4ed8"],
  ["PAID", "#1a7f37"],
  ["VOID", "#c62828"],
];

export function renderStampCanvas(text, color, { sub = "", border = true, font = "bold 64px system-ui, Arial, sans-serif" } = {}) {
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  ctx.font = font;
  const subFont = "600 26px system-ui, Arial, sans-serif";
  const tw = ctx.measureText(text).width;
  ctx.font = subFont;
  const sw = sub ? ctx.measureText(sub).width : 0;
  const pad = border ? 28 : 6;
  c.width = Math.ceil(Math.max(tw, sw) + pad * 2);
  c.height = sub ? 140 : 100;
  ctx.font = font;
  ctx.fillStyle = ctx.strokeStyle = color;
  if (border) {
    ctx.lineWidth = 7;
    const r = 16;
    ctx.beginPath();
    ctx.roundRect(4, 4, c.width - 8, c.height - 8, r);
    ctx.stroke();
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, c.width / 2, sub ? 52 : c.height / 2 + 2);
  if (sub) {
    ctx.font = subFont;
    ctx.fillText(sub, c.width / 2, 106);
  }
  return c;
}

export async function stamp(app) {
  app.requireDoc();
  const v = await modal({
    title: "Stamp",
    fields: [
      { name: "label", label: "Stamp", type: "select", options: [...STAMPS.map(([s]) => [s, s]), ["custom", "Custom…"]], value: "APPROVED" },
      { name: "custom", label: "Custom text", value: "" },
      { name: "color", label: "Color (custom)", type: "color", value: "#1d4ed8" },
      { name: "date", label: "Add date and time", type: "checkbox", value: true },
      { name: "author", label: "Name", value: localStorage.getItem("pdstef.author") || "" },
    ],
  });
  if (!v) return;
  localStorage.setItem("pdstef.author", v.author);
  const preset = STAMPS.find(([s]) => s === v.label);
  const text = v.label === "custom" ? v.custom || "STAMP" : t(v.label);
  const color = preset && v.label !== "custom" ? preset[1] : v.color;
  const sub = [v.author, v.date ? new Date().toLocaleString(getLang(), { dateStyle: "short", timeStyle: "short" }) : ""].filter(Boolean).join(" · ");
  const canvas = renderStampCanvas(text.toUpperCase(), color, { sub });
  await placeCanvas(app, canvas, { title: "Click or drag where to place the stamp", width: 160, label: "Stamp", opacity: 0.9 });
}

/** Posiziona sul documento un'immagine generata su canvas (timbri, firme, simboli). */
export async function placeCanvas(app, canvas, { title, width = 150, label = "Edit", opacity = 1 }) {
  const marks = await app.pickRects({ title, defaultSize: [width, (width * canvas.height) / canvas.width] });
  if (!marks) return false;
  const png = await canvasToBytes(canvas, "image/png");
  await app.applyEdit(
    async (doc) => {
      const img = await doc.embedPng(png);
      for (const m of marks) drawImageInRect(doc.getPage(m.pageIndex), img, m.rect, { opacity });
    },
    { label }
  );
  return true;
}

// ------------------------------------------------------------------ simboli rapidi (compila e firma)
export async function quickMark(app, kind) {
  const map = {
    check: ["✓", "bold 90px system-ui, sans-serif"],
    cross: ["✗", "bold 90px system-ui, sans-serif"],
    dot: ["●", "70px system-ui, sans-serif"],
    date: [new Date().toLocaleDateString(getLang()), "48px system-ui, sans-serif"],
  };
  const [text, font] = map[kind];
  const c = renderStampCanvas(text, localStorage.getItem("pdstef.inkColor") || "#111111", { border: false, font });
  await placeCanvas(app, c, { title: "Click where to place it", width: kind === "date" ? 80 : 14, label: "Fill & sign" });
}

// ------------------------------------------------------------------ immagini
export async function insertImage(app) {
  app.requireDoc();
  const [f] = await pickFiles({ accept: "image/*" });
  if (!f) return;
  const bmp = await createImageBitmap(new Blob([f.bytes]));
  const marks = await app.pickRects({ title: "Click or drag where to place the image", defaultSize: [200, (200 * bmp.height) / bmp.width] });
  if (!marks) return;
  await app.applyEdit(
    async (doc) => {
      const img = await embedAnyImage(doc, f.bytes);
      for (const m of marks) drawImageInRect(doc.getPage(m.pageIndex), img, m.rect);
    },
    { label: "Insert image" }
  );
}

// ------------------------------------------------------------------ forme
export async function shape(app, kind) {
  app.requireDoc();
  const key = "pdstef.shape";
  const saved = JSON.parse(localStorage.getItem(key) || '{"stroke":"#e01b24","width":2,"fill":"#ffff00","fillOn":false,"opacity":100}');
  const v = await modal({
    title: "Shape style",
    fields: [
      { name: "stroke", label: "Line color", type: "color", value: saved.stroke },
      { name: "width", label: "Line width", type: "number", min: 0, max: 30, step: 0.5, value: saved.width },
      ...(kind === "rect" || kind === "ellipse"
        ? [
            { name: "fillOn", label: "Fill", type: "checkbox", value: saved.fillOn },
            { name: "fill", label: "Fill color", type: "color", value: saved.fill },
          ]
        : []),
      { name: "opacity", label: "Opacity (%)", type: "range", min: 10, max: 100, value: saved.opacity },
    ],
  });
  if (!v) return;
  localStorage.setItem(key, JSON.stringify({ ...saved, ...v }));
  const marks = await app.pickRects({ title: kind === "line" || kind === "arrow" ? "Drag from start to end" : "Drag to draw the shape" });
  if (!marks) return;
  const [m] = marks;
  await app.applyEdit(
    (doc) => {
      const page = doc.getPage(m.pageIndex);
      const borderColor = rgb(...hexToRgb01(v.stroke));
      const opacity = v.opacity / 100;
      const [x1, y1, x2, y2] = m.rect;
      const common = { borderColor, borderWidth: v.width, borderOpacity: opacity, opacity, color: v.fillOn ? rgb(...hexToRgb01(v.fill)) : undefined };
      if (kind === "rect") page.drawRectangle({ x: x1, y: y1, width: x2 - x1, height: y2 - y1, ...common });
      else if (kind === "ellipse") page.drawEllipse({ x: (x1 + x2) / 2, y: (y1 + y2) / 2, xScale: (x2 - x1) / 2, yScale: (y2 - y1) / 2, ...common });
      else {
        const [sx, sy] = m.from;
        const [ex, ey] = m.to;
        page.drawLine({ start: { x: sx, y: sy }, end: { x: ex, y: ey }, thickness: v.width || 1, color: borderColor, opacity });
        if (kind === "arrow") {
          const ang = Math.atan2(ey - sy, ex - sx);
          const len = Math.max(8, v.width * 5);
          for (const d of [Math.PI - 0.45, Math.PI + 0.45])
            page.drawLine({ start: { x: ex, y: ey }, end: { x: ex + len * Math.cos(ang + d), y: ey + len * Math.sin(ang + d) }, thickness: v.width || 1, color: borderColor, opacity });
        }
      }
    },
    { label: "Shape" }
  );
}

// ------------------------------------------------------------------ coprente (bianchetto)
export async function whiteout(app) {
  app.requireDoc();
  toast(t("Whiteout only hides content visually. To really remove it use Redact."), "info", 6000);
  const marks = await app.pickRects({ title: "Drag over the areas to cover", multi: true, color: "#888", fill: "rgba(255,255,255,.85)" });
  if (!marks) return;
  await app.applyEdit(
    (doc) => {
      for (const { pageIndex, rect } of marks) doc.getPage(pageIndex).drawRectangle({ x: rect[0], y: rect[1], width: rect[2] - rect[0], height: rect[3] - rect[1], color: rgb(1, 1, 1) });
    },
    { label: "Whiteout" }
  );
}

// ------------------------------------------------------------------ metadati
export async function editMetadata(app) {
  app.requireDoc();
  const { info } = await app.pdfDoc.getMetadata();
  const v = await modal({
    title: "Document properties",
    fields: [
      { name: "title", label: "Title", value: info.Title || "" },
      { name: "author", label: "Author", value: info.Author || "" },
      { name: "subject", label: "Subject", value: info.Subject || "" },
      { name: "keywords", label: "Keywords", value: info.Keywords || "", help: "Comma separated" },
      { name: "creator", label: "Application", value: info.Creator || "" },
      { name: "lang", label: "Language (e.g. it-IT)", value: "" },
    ],
  });
  if (!v) return;
  await app.applyEdit(
    (doc) => {
      doc.setTitle(v.title, { showInWindowTitleBar: !!v.title });
      doc.setAuthor(v.author);
      doc.setSubject(v.subject);
      doc.setKeywords(v.keywords.split(",").map((s) => s.trim()).filter(Boolean));
      doc.setCreator(v.creator);
      doc.setProducer("PDsteF");
      doc.setModificationDate(new Date());
      if (v.lang) doc.setLanguage(v.lang);
    },
    { label: "Document properties" }
  );
}

// ------------------------------------------------------------------ appiattimento
export async function flatten(app) {
  app.requireDoc();
  const v = await modal({
    title: "Flatten",
    intro: "Merges form fields and annotations into the page content: they can no longer be edited.",
    fields: [
      { name: "forms", label: "Form fields", type: "checkbox", value: true },
      { name: "annots", label: "Comments and annotations", type: "checkbox", value: true },
    ],
  });
  if (!v) return;
  await app.applyEdit(
    (doc) => {
      if (v.forms) {
        try {
          doc.getForm().flatten();
        } catch (e) {
          console.warn("flatten form", e);
        }
      }
      if (v.annots) flattenAnnotations(doc);
    },
    { label: "Flatten" }
  );
}

function flattenAnnotations(doc) {
  const ctx = doc.context;
  const num = (o) => (o instanceof PDFNumber ? o.asNumber() : 0);
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    const keep = [];
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      const annot = ctx.lookup(ref, PDFDict);
      const subtype = annot.get(PDFName.of("Subtype"))?.toString();
      const flags = num(annot.get(PDFName.of("F")));
      if (subtype === "/Link" || subtype === "/Popup" || subtype === "/Widget" || flags & 2) {
        if (subtype !== "/Popup") keep.push(ref);
        continue;
      }
      let ap = annot.lookup(PDFName.of("AP"));
      let n = ap instanceof PDFDict ? ap.get(PDFName.of("N")) : null;
      let nObj = n ? ctx.lookup(n) : null;
      if (nObj instanceof PDFDict && !(nObj.get(PDFName.of("BBox")))) {
        // dizionario di stati: usa /AS
        const as = annot.get(PDFName.of("AS"));
        n = as ? nObj.get(as) : null;
        nObj = n ? ctx.lookup(n) : null;
      }
      const rect = annot.lookup(PDFName.of("Rect"), PDFArray)?.asArray().map(num);
      if (!(n instanceof PDFRef) || !rect || !nObj) {
        keep.push(ref);
        continue;
      }
      const sdict = nObj.dict || nObj;
      const bbox = sdict.lookup(PDFName.of("BBox"), PDFArray)?.asArray().map(num) || [0, 0, 1, 1];
      const mtx = sdict.lookup(PDFName.of("Matrix"), PDFArray)?.asArray().map(num) || [1, 0, 0, 1, 0, 0];
      // bbox trasformata dalla Matrix
      const pts = [
        [bbox[0], bbox[1]],
        [bbox[2], bbox[1]],
        [bbox[0], bbox[3]],
        [bbox[2], bbox[3]],
      ].map(([x, y]) => [mtx[0] * x + mtx[2] * y + mtx[4], mtx[1] * x + mtx[3] * y + mtx[5]]);
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const [bx1, by1, bx2, by2] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const [rx1, ry1, rx2, ry2] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
      const sx = bx2 - bx1 ? (rx2 - rx1) / (bx2 - bx1) : 1;
      const sy = by2 - by1 ? (ry2 - ry1) / (by2 - by1) : 1;
      const name = page.node.newXObject("FlatAnnot", n);
      page.pushOperators(pushGraphicsState(), concatTransformationMatrix(sx, 0, 0, sy, rx1 - bx1 * sx, ry1 - by1 * sy), drawObject(name), popGraphicsState());
    }
    if (keep.length) page.node.set(PDFName.of("Annots"), ctx.obj(keep));
    else page.node.delete(PDFName.of("Annots"));
  }
}
