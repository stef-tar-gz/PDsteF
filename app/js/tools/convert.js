// Conversioni ed esportazione: PDF→immagini, PDF→testo/HTML, immagini→PDF, compressione.
import { PDFLib, loadPdf, renderPageToCanvas, canvasToBytes, pageText } from "../lib.js";
import { t, modal, toast, progress, parseRanges, baseName } from "../ui.js";
import { pickFiles, saveBytes } from "../platform.js";
import { zipFiles } from "../zip.js";
import { embedAnyImage, garbageCollect } from "./common.js";

const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRawStream, PDFNumber, PDFRef, PDFStream } = PDFLib;

// ------------------------------------------------------------------ PDF → immagini
export async function exportImages(app) {
  app.requireDoc();
  const v = await modal({
    title: "Export as images",
    fields: [
      { name: "format", label: "Format", type: "select", options: [["png", "PNG"], ["jpeg", "JPEG"], ["webp", "WebP"]], value: "png" },
      { name: "dpi", label: "Resolution (DPI)", type: "select", options: ["72", "96", "150", "200", "300", "600"], value: "150" },
      { name: "pages", label: "Pages", value: "all" },
    ],
  });
  if (!v) return;
  await app.commitEditors();
  const idx = parseRanges(v.pages, app.numPages);
  const pr = progress("Exporting");
  const files = [];
  try {
    for (const [k, i] of idx.entries()) {
      pr.set(k / idx.length, t("Page {n}", { n: i + 1 }));
      const { canvas } = await renderPageToCanvas(app.pdfDoc, i + 1, +v.dpi / 72, { forPrint: true });
      const ext = v.format === "jpeg" ? "jpg" : v.format;
      files.push({ name: `${app.baseName}-${String(i + 1).padStart(3, "0")}.${ext}`, data: await canvasToBytes(canvas, "image/" + v.format, 0.92) });
    }
  } finally {
    pr.close();
  }
  if (files.length === 1) return saveBytes(files[0].data, files[0].name, { mime: "image/" + v.format });
  await saveBytes(zipFiles(files), `${app.baseName}-${t("images")}.zip`, { mime: "application/zip" });
}

// ------------------------------------------------------------------ PDF → testo / HTML
export async function exportText(app) {
  app.requireDoc();
  const v = await modal({
    title: "Export text",
    fields: [{ name: "format", label: "Format", type: "select", options: [["txt", "Plain text (.txt)"], ["md", "Markdown (.md)"], ["html", "Web page (.html)"]], value: "txt" }],
  });
  if (!v) return;
  const pages = [];
  for (let n = 1; n <= app.numPages; n++) pages.push(await pageText(app.pdfDoc, n));
  let out;
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  if (v.format === "html")
    out = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(app.state.name)}</title><style>body{font:16px/1.5 system-ui;max-width:48rem;margin:2rem auto;padding:0 1rem}section{border-bottom:1px solid #ccc;padding:1rem 0}h2{font-size:.8rem;color:#666}</style></head><body>${pages
      .map((p, i) => `<section><h2>${i + 1}</h2>${p.split(/\n{2,}|\n/).map((l) => `<p>${esc(l)}</p>`).join("")}</section>`)
      .join("")}</body></html>`;
  else if (v.format === "md") out = pages.map((p, i) => `<!-- ${t("Page {n}", { n: i + 1 })} -->\n\n${p}`).join("\n\n---\n\n");
  else out = pages.join("\n\f\n");
  const mime = { txt: "text/plain", md: "text/markdown", html: "text/html" }[v.format];
  await saveBytes(new TextEncoder().encode(out), `${app.baseName}.${v.format}`, { mime });
}

// ------------------------------------------------------------------ immagini → PDF
export async function imagesToPdf(app, entries = null) {
  const files = entries || (await pickFiles({ multiple: true, accept: "image/*" }));
  if (!files.length) return;
  const v = await modal({
    title: "Create PDF from images",
    intro: t("{n} images selected.", { n: files.length }),
    fields: [
      { name: "size", label: "Page size", type: "select", options: [["fit", "Same as image"], ["a4", "A4"], ["letter", "Letter"]], value: "a4" },
      { name: "margin", label: "Margin (mm)", type: "number", min: 0, max: 50, value: 10 },
      { name: "add", label: "Append to the open document", type: "checkbox", value: false, disabled: !app.pdfDoc },
    ],
  });
  if (!v) return;
  const sizes = { a4: [595.28, 841.89], letter: [612, 792] };
  const build = async (doc) => {
    for (const f of files) {
      const img = await embedAnyImage(doc, f.bytes, f.file?.type);
      let [pw, ph] = sizes[v.size] || [img.width * 0.75, img.height * 0.75];
      if (sizes[v.size] && img.width > img.height) [pw, ph] = [ph, pw];
      const m = sizes[v.size] ? (v.margin * 72) / 25.4 : 0;
      const scale = Math.min((pw - 2 * m) / img.width, (ph - 2 * m) / img.height);
      const [w, h] = [img.width * scale, img.height * scale];
      doc.addPage([pw, ph]).drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
    }
  };
  if (v.add && app.pdfDoc) return app.applyEdit(build, { label: "Add images" });
  const doc = await PDFDocument.create();
  await build(doc);
  const bytes = await doc.save();
  await app.openDocument({ name: baseName(files[0].name.replace(/\.\w+$/, "")) + ".pdf", bytes });
  app.markDirty(true);
}

// ------------------------------------------------------------------ compressione
async function inflate(data) {
  const ds = new DecompressionStream("deflate");
  const stream = new Blob([data]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Decodifica un'immagine PDF semplice in un canvas, oppure null se il formato non è gestito. */
async function decodeImage(ctx, stream) {
  const d = stream.dict;
  const get = (k) => d.lookup(PDFName.of(k));
  if (get("ImageMask")?.toString() === "true" || get("Decode") || get("Mask") instanceof PDFArray) return null;
  const bpc = get("BitsPerComponent") instanceof PDFNumber ? get("BitsPerComponent").asNumber() : 8;
  let cs = get("ColorSpace");
  let comps = null;
  if (cs instanceof PDFName) comps = { "/DeviceRGB": 3, "/DeviceGray": 1, "/CalRGB": 3, "/CalGray": 1 }[cs.toString()] || null;
  else if (cs instanceof PDFArray && cs.lookup(0, PDFName).toString() === "/ICCBased") {
    const icc = cs.lookup(1, PDFStream);
    const n = icc?.dict.lookup(PDFName.of("N"));
    comps = n instanceof PDFNumber && (n.asNumber() === 3 || n.asNumber() === 1) ? n.asNumber() : null;
  }
  if (!comps) return null;
  let filter = get("Filter");
  if (filter instanceof PDFArray) filter = filter.size() === 1 ? filter.lookup(0) : null;
  const filterName = filter?.toString();
  const width = get("Width").asNumber();
  const height = get("Height").asNumber();
  const raw = stream.getContents();
  let bitmap;
  if (filterName === "/DCTDecode") {
    bitmap = await createImageBitmap(new Blob([raw], { type: "image/jpeg" }));
  } else if (filterName === "/FlateDecode" && bpc === 8 && !get("DecodeParms")) {
    const px = await inflate(raw);
    if (px.length < width * height * comps) return null;
    const img = new ImageData(width, height);
    for (let i = 0, j = 0; i < width * height; i++, j += comps) {
      img.data[i * 4] = px[j];
      img.data[i * 4 + 1] = comps === 3 ? px[j + 1] : px[j];
      img.data[i * 4 + 2] = comps === 3 ? px[j + 2] : px[j];
      img.data[i * 4 + 3] = 255;
    }
    bitmap = await createImageBitmap(img);
  } else return null;
  return { bitmap, width, height, gray: comps === 1 };
}

export async function compress(app) {
  app.requireDoc();
  const v = await modal({
    title: "Reduce file size",
    fields: [
      {
        name: "level",
        label: "Level",
        type: "select",
        options: [
          ["lossless", "Lossless (restructure only)"],
          ["medium", "Medium (images at 150 DPI)"],
          ["strong", "Strong (images at 100 DPI)"],
        ],
        value: "medium",
      },
    ],
  });
  if (!v) return;
  const bytes = await app.getCurrentBytes();
  const before = bytes.length;
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const pr = progress("Compressing");
  try {
    if (v.level !== "lossless") {
      const { dpi, q } = v.level === "medium" ? { dpi: 150, q: 0.72 } : { dpi: 100, q: 0.55 };
      // Dimensione massima di ogni immagine sulla pagina, per calcolare i DPI effettivi.
      const maxPx = (dpi / 72) * 842; // un'immagine a tutta pagina A4
      const objs = doc.context.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFStream && o.dict.lookup(PDFName.of("Subtype"))?.toString() === "/Image");
      let k = 0;
      for (const [ref, stream] of objs) {
        pr.set(k++ / objs.length, t("Image {n} of {total}", { n: k, total: objs.length }));
        try {
          const dec = await decodeImage(doc.context, stream);
          if (!dec) continue;
          const scale = Math.min(1, maxPx / Math.max(dec.width, dec.height));
          const c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(dec.width * scale));
          c.height = Math.max(1, Math.round(dec.height * scale));
          const cx = c.getContext("2d");
          cx.fillStyle = "#fff";
          cx.fillRect(0, 0, c.width, c.height);
          cx.drawImage(dec.bitmap, 0, 0, c.width, c.height);
          const jpg = await canvasToBytes(c, "image/jpeg", q);
          if (jpg.length >= stream.getContents().length) continue;
          const d = stream.dict;
          const nd = doc.context.obj({ Type: "XObject", Subtype: "Image", Width: c.width, Height: c.height, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "DCTDecode" });
          for (const key of ["SMask", "Intent", "Interpolate", "OC", "Metadata"]) {
            const val = d.get(PDFName.of(key));
            if (val) nd.set(PDFName.of(key), val);
          }
          doc.context.assign(ref, PDFRawStream.of(nd, jpg));
        } catch (e) {
          console.warn("compress image", e);
        }
      }
    }
    garbageCollect(doc);
    const out = await doc.save({ useObjectStreams: true });
    if (out.length >= before) {
      toast(t("The file is already optimized: no reduction possible at this level."));
      return;
    }
    await app.replaceBytes(out, { label: "Reduce file size" });
    toast(t("Size reduced from {a} to {b} (−{p}%). Save to keep it.", { a: kb(before), b: kb(out.length), p: Math.round((1 - out.length / before) * 100) }), "success", 7000);
  } finally {
    pr.close();
  }
}
const kb = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB");
